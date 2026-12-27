import type { HomeSlot, InstallationFiles } from "@agent-bus/installation-files/contract";
import type { HomeAdmission } from "@agent-bus/native/contract";
import { Effect, Schema, Semaphore } from "effect";

export const homeId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));
const attempt = Schema.Struct({ instanceId: homeId, oldGenerationId: homeId, attemptId: homeId });
export type Attempt = typeof attempt.Type;
type Replacement = Attempt & { readonly replacementGenerationId: string };
type Request =
  | (Attempt & { readonly action: "status" | "close" })
  | (Replacement & { readonly action: "bind" | "release" });

const unknown = {
  acceptedPending: null,
  unknownAdds: null,
  activeExecution: null,
  unknownExecution: null,
  unprovenRoutes: null,
} as const;
type Inventory = { readonly [K in keyof typeof unknown]: number | null };

/** Trusted input from the enrolled owner. An absent observation cannot authorize first use. */
export type HomeObservation = Attempt & {
  readonly installation: string;
  readonly intent: "close" | "bind" | "release";
  readonly replacementGenerationId?: string;
  /** After restart, a new empty provider cannot prove that prior helpers have exited. */
  readonly priorWorkSettled: boolean;
  readonly inventory: Inventory | null;
};

export class RecoveryRefused extends Schema.TaggedError<RecoveryRefused>()("RecoveryRefused", {}) {}
const refuse = () => new RecoveryRefused();
const validId = Schema.is(homeId);
export const validAttempt = Schema.is(attempt);
const same = (a: Attempt, b: Attempt) =>
  a.instanceId === b.instanceId &&
  a.oldGenerationId === b.oldGenerationId &&
  a.attemptId === b.attemptId;

const phases = ["closed", "bound", "released"] as const;
type Phase = HomeSlot["phase"];
const receipt = (key: Attempt, phase: Phase, replacementGenerationId?: string) => ({
  instanceId: key.instanceId,
  oldGenerationId: key.oldGenerationId,
  attemptId: key.attemptId,
  phase,
  ...(phase === "closed" ? {} : { replacementGenerationId }),
});
type Receipt = ReturnType<typeof receipt>;
const encode = (installation: string, record: Receipt) =>
  JSON.stringify({ version: 1, installation, ...record });
const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ...attempt.fields,
      replacementGenerationId: Schema.optionalKey(homeId),
    })
  )
);

type Files = Pick<InstallationFiles, "identity" | "publishHome" | "readHome">;

/** Read all three slots. Missing predecessors, foreign records and conflicting replacements refuse. */
export function history(
  files: Files,
  installation: string,
  instanceId: string,
  oldGenerationId: string
) {
  return Effect.gen(function* () {
    const rows: Receipt[] = [];
    for (const phase of phases) {
      const bytes = yield* files.readHome({ instanceId, oldGenerationId, phase });
      if (bytes === undefined) continue;
      const key = yield* decode(bytes).pipe(Effect.mapError(refuse));
      const row = receipt(key, phase, key.replacementGenerationId);
      if (
        phase !== phases[rows.length] ||
        row.instanceId !== instanceId ||
        row.oldGenerationId !== oldGenerationId ||
        encode(installation, row) !== bytes ||
        (rows[0] && !same(rows[0], row)) ||
        (phase !== "closed" &&
          (!row.replacementGenerationId || row.replacementGenerationId === oldGenerationId)) ||
        (phase === "released" && rows[1]?.replacementGenerationId !== row.replacementGenerationId)
      )
        return yield* refuse();
      rows.push(row);
    }
    return rows;
  });
}

function inventoryOf(value: Inventory | null) {
  if (value === null) return unknown;
  if (!value || Object.keys(value).length !== Object.keys(unknown).length) return undefined;
  for (const key of Object.keys(unknown) as (keyof Inventory)[]) {
    const count = value[key];
    if (
      !Object.hasOwn(value, key) ||
      (count !== null && (!Number.isSafeInteger(count) || count < 0))
    )
      return undefined;
  }
  return { ...value };
}

/**
 * One retiring generation per enrolled writer. Construct before exposing native work.
 * The trusted owner holds its proof stable for the decision, never through provider cleanup.
 * No management transport or replacement activation is provided here.
 */
export function retireHome(
  files: Files,
  owner: {
    readonly installation: string;
    readonly instanceId: string;
    readonly oldGenerationId: string;
    readonly admission: HomeAdmission;
  },
  withAuthority: <A>(
    use: (proof: HomeObservation | undefined) => Effect.Effect<A, RecoveryRefused>
  ) => Effect.Effect<A, RecoveryRefused>
) {
  const { installation, instanceId, oldGenerationId, admission } = owner;
  const serial = Semaphore.makeUnsafe(1);
  const load = (generation: string) => history(files, installation, instanceId, generation);
  const decide = (request: Request, proof: HomeObservation | undefined, locallyDrained: boolean) =>
    Effect.gen(function* () {
      if (
        !proof ||
        !validAttempt(proof) ||
        !validAttempt(request) ||
        !["status", "close", "bind", "release"].includes(request.action) ||
        !["close", "bind", "release"].includes(proof.intent) ||
        (request.action === "bind" || request.action === "release"
          ? !validId(request.replacementGenerationId)
          : "replacementGenerationId" in request) ||
        request.instanceId !== instanceId ||
        proof.instanceId !== instanceId ||
        proof.oldGenerationId !== oldGenerationId ||
        proof.installation !== installation ||
        (yield* files.identity) !== installation ||
        !admission.isClosed()
      )
        return yield* refuse();
      const replacement = proof.replacementGenerationId;
      if (
        proof.intent === "close"
          ? replacement !== undefined
          : !validId(replacement) || replacement === oldGenerationId
      )
        return yield* refuse();

      const rows = yield* load(request.oldGenerationId);
      const latest = rows.at(-1);
      if (latest && !same(request, latest)) return yield* refuse();
      // Follow locally proven successors up to the current attested hold.
      let head = latest;
      const seen = new Set<string>();
      while (head && head.oldGenerationId !== oldGenerationId) {
        if (
          head.phase !== "released" ||
          !head.replacementGenerationId ||
          seen.has(head.oldGenerationId)
        )
          return yield* refuse();
        seen.add(head.oldGenerationId);
        head = (yield* load(head.replacementGenerationId)).at(-1);
        if (!head) return yield* refuse();
      }
      if (
        head &&
        (!same(head, proof) ||
          (head.phase !== "closed" && head.replacementGenerationId !== replacement) ||
          (head.phase === "released" && proof.intent !== "release"))
      )
        return yield* refuse();
      // A matching stale attestation is insufficient once the replacement itself has closed.
      if (replacement && (yield* load(replacement)).length) return yield* refuse();
      const current = same(request, proof);
      const drained = locallyDrained && proof.priorWorkSettled === true;
      const inventory = inventoryOf(proof.inventory);
      if (!inventory) return yield* refuse();
      if (request.action === "status") {
        if (!latest) return yield* refuse();
        if (!current) return { ...latest, current: false } as const;
        if (latest.phase !== "closed" || !drained) return { ...latest, current: true } as const;
        return { ...latest, phase: "drained", current: true, inventory } as const;
      }

      const phase =
        request.action === "close" ? "closed" : request.action === "bind" ? "bound" : "released";
      const value = receipt(
        request,
        phase,
        "replacementGenerationId" in request ? request.replacementGenerationId : undefined
      );
      const prior = rows.find((r) => r.phase === phase);
      if (prior) {
        if (encode(installation, value) !== encode(installation, prior)) return yield* refuse();
        return prior;
      }
      if (!current || proof.intent !== request.action || phases[rows.length] !== phase)
        return yield* refuse();
      // No implicit pending-input carry policy. CIM must prove any future exception separately.
      if (
        phase !== "closed" &&
        (replacement !== value.replacementGenerationId ||
          !drained ||
          Object.values(inventory).some((n) => n !== 0))
      )
        return yield* refuse();
      yield* files.publishHome(value, encode(installation, value));
      return value;
    }).pipe(Effect.mapError(refuse));

  return Effect.as(admission.close, (request: Request) =>
    serial.withPermit(
      Effect.suspend(() => {
        // Drain is monotone after closure. Never combine an earlier zero inventory with a later drain.
        const locallyDrained = admission.isDrained();
        return withAuthority((proof) =>
          Effect.uninterruptible(decide(request, proof, locallyDrained))
        );
      })
    )
  );
}
