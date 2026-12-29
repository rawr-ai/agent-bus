import { Schema } from "effect";
import { WakeBinding } from "./wake.ts";

// Private Unix control only. Neither the caller nor a reply can carry a home path.
const id = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));
const key = {
  instanceId: Schema.String.check(Schema.isPattern(/^(?!(?:local|all)$)[a-z][a-z0-9_-]{0,31}$/)),
  oldGenerationId: id,
  attemptId: id,
};
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const unresolved = { caseId: digest, cohortId: digest };
export const SwitchRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("hold"),
    ...key,
    settlement: Schema.optionalKey(Schema.Struct({ ...unresolved, challenge: digest })),
  }),
  Schema.Struct({ action: Schema.Literal("status"), ...key }),
  Schema.Struct({
    action: Schema.Literal("release"),
    ...key,
    receipt: id,
    replacementGenerationId: id,
  }),
]);

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const token = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/));
const pending = Schema.Struct({
  threadId: token,
  clientUserMessageId: token,
  queueId: token,
  input: digest,
});
const report = {
  inventory: Schema.Struct({
    acceptedPending: count,
    unknownAdds: count,
    activeExecution: Schema.NullOr(count),
    unknownExecution: count,
    unprovenRoutes: Schema.NullOr(count),
  }),
  unanswered: Schema.Struct({ adds: count, removals: count, resumes: count, helpers: count }),
};
export const SwitchResult = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("unknown") }),
  Schema.Struct({ ...key, phase: Schema.Literal("unknown") }),
  Schema.Struct({ ...key, ...report, ...unresolved, phase: Schema.Literal("unknown") }),
  Schema.Struct({ ...key, ...report, phase: Schema.Literals(["unknown", "draining"]) }),
  Schema.Struct({
    ...key,
    ...report,
    phase: Schema.Literal("held"),
    receipt: id,
    pending: Schema.Array(pending).check(Schema.isMaxLength(256)),
  }),
  Schema.Struct({ ...key, phase: Schema.Literal("released"), replacementGenerationId: id }),
]);

// Private file formats. A refusal may be displayed by the CLI, so name only
// known fields and row indices. Schema errors can include the supplied values.
const strict = { onExcessProperty: "error" } as const;
export const EnrolledHome = Schema.Struct({
  instanceId: key.instanceId,
  home: Schema.NonEmptyString,
  oldGenerationId: id,
  aliases: Schema.Array(key.instanceId),
});
const enrollment = Schema.Struct({
  version: Schema.Literal(1),
  installation: Schema.String,
  homes: Schema.NonEmptyArray(EnrolledHome),
  helperSha256: Schema.optionalKey(digest),
});
export const DesktopId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
);
const routes = Schema.Struct({
  version: Schema.Literal(1),
  assignments: Schema.Array(
    Schema.Struct({
      instanceId: key.instanceId,
      generationId: id,
      joinId: DesktopId,
      binding: WakeBinding,
    })
  ),
  held: Schema.Array(Schema.Struct({ address: Schema.NonEmptyString, session: DesktopId })),
});

const parseEnrollment = Schema.decodeUnknownOption(enrollment, strict);
const parseRoutes = Schema.decodeUnknownOption(routes, strict);
const validSession = Schema.is(DesktopId);
const validRun = Schema.is(token);

type EnrollmentInput = {
  readonly installation: string;
  readonly enrollment: unknown;
  readonly currentHome: (home: string) => boolean;
};

export function decodeHomeEnrollment(input: EnrollmentInput) {
  const decoded = parseEnrollment(input.enrollment);
  if (decoded._tag === "None") return "enrollment.json must match the version 1 enrollment format";
  const seed = decoded.value;
  if (seed.installation !== input.installation)
    return "enrollment.json installation differs from the local installation";
  const paths = new Set<string>();
  const names = new Set<string>();
  for (const [i, row] of seed.homes.entries()) {
    if (paths.has(row.home)) return `homes[${i}].home duplicates an enrolled home`;
    if (!input.currentHome(row.home))
      return `homes[${i}].home must name an existing canonical directory`;
    paths.add(row.home);
    for (const name of [row.instanceId, ...row.aliases]) {
      if (names.has(name)) return `homes[${i}] repeats an instance ID or alias`;
      names.add(name);
    }
  }
  return seed.homes;
}

/** The writer supplies restored generations. File checks have only the seed. */
export function decodeDesktopRoutes(
  input: unknown,
  installation: string,
  generationOf: (instanceId: string) => string | undefined
) {
  const decoded = parseRoutes(input);
  if (decoded._tag === "None") return "routes must match the version 1 assignments and held format";
  const { assignments, held } = decoded.value;
  const addresses = new Set<string>();
  const sessions = new Set<string>();
  const reserve = (path: string, { address, session }: { address: string; session: string }) => {
    if (!validSession(session)) return `${path}.session must be a lowercase UUID`;
    if (address.trim() !== address || address.startsWith("#") || address === "*")
      return `${path}.address must be a direct address without surrounding whitespace`;
    if (addresses.has(address)) return `${path}.address duplicates another route`;
    if (sessions.has(session)) return `${path}.session duplicates another route`;
    addresses.add(address);
    sessions.add(session);
  };
  for (const [i, pair] of held.entries()) {
    const error = reserve(`held[${i}]`, pair);
    if (error) return error;
  }
  const joins = new Set<string>();
  for (const [i, { instanceId, generationId, joinId, binding }] of assignments.entries()) {
    const path = `assignments[${i}]`;
    const generation = generationOf(instanceId);
    if (generation === undefined)
      return `${path}.instanceId must name an enrolled instance directly`;
    if (generation !== generationId) return `${path}.generationId differs from enrollment`;
    if (binding.runtime !== "codex") return `${path}.binding.runtime must be codex`;
    if (binding.installation !== installation)
      return `${path}.binding.installation differs from enrollment`;
    if (!validRun(binding.run)) return `${path}.binding.run is invalid`;
    if (joins.has(joinId)) return `${path}.joinId duplicates another assignment`;
    joins.add(joinId);
    const error = reserve(`${path}.binding`, binding);
    if (error) return error;
  }
  return { assignments, addresses, sessions };
}

export function checkDesktopRoutes(
  input: EnrollmentInput & { readonly routes: unknown }
): string | undefined {
  const homes = decodeHomeEnrollment(input);
  if (typeof homes === "string") return homes;
  const generations = new Map(homes.map((home) => [home.instanceId, home.oldGenerationId]));
  const checked = decodeDesktopRoutes(input.routes, input.installation, (instanceId) =>
    generations.get(instanceId)
  );
  return typeof checked === "string" ? checked : undefined;
}
