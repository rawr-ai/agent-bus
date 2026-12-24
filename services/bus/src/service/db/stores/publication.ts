import { LedgerError } from "@agent-bus/protocol/errors";
import { OrientationId } from "@agent-bus/protocol/identity";
import { MessageJson } from "@agent-bus/protocol/messages";
import { Effect, Option, Schema } from "effect";
import {
  type GuardedAppend,
  type Ledger,
  messageIri,
  type PointQuery,
  validEntryId,
} from "../../../../../../src/Ledger.ts";
import type { Pin } from "../../../../../../src/Query.ts";
import {
  type Designation,
  type DesignationResult,
  revisionIri,
  scopeIri,
  type WitnessRead,
  witnessIri,
} from "../../model/policy/orientation-store";

const PointerRows = Schema.Array(Schema.Tuple([Schema.String]));
const WitnessRows = Schema.Array(
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
  ])
);

/** A retry needs the original notification and linked revision, even after supersession. */
const witnessAt = (operation: string, cut: Pin, query: PointQuery) =>
  Effect.gen(function* () {
    const rawRows = yield* query(
      witnessIri(operation),
      ["?intent", "?revision", "?entry", "?json", "?scope", "?record", "?revisionEntry"],
      {
        "@type": "bus:OrientationWitness",
        "bus:intent": "?intent",
        "bus:revision": "?revision",
        "bus:notification": "?entry",
      },
      {
        "@id": revisionIri(operation),
        "@type": "bus:OrientationRevision",
        "bus:scope": "?scope",
        "bus:record": "?record",
        "bus:notification": "?revisionEntry",
      },
      { "@id": "?entry", "@type": "bus:Message", "bus:json": "?json" }
    );
    if (rawRows.length === 0) return { status: "ABSENT", cut } satisfies WitnessRead;
    const rows = Schema.decodeUnknownOption(WitnessRows)(rawRows);
    const row = Option.isSome(rows) && rows.value.length === 1 ? rows.value[0] : undefined;
    if (row === undefined) return { status: "MALFORMED", cut } satisfies WitnessRead;
    const [intent, revision, entry, json, , , revisionEntry] = row;
    const decoded = yield* Effect.option(Schema.decodeUnknownEffect(MessageJson)(json));
    if (
      revision !== operation ||
      Option.isNone(decoded) ||
      decoded.value.kind !== "message" ||
      !validEntryId(decoded.value.id) ||
      decoded.value.id === operation ||
      entry !== messageIri(decoded.value.id) ||
      revisionEntry !== entry
    ) {
      return { status: "MALFORMED", cut } satisfies WitnessRead;
    }
    return {
      status: "FOUND",
      intent,
      revision,
      notification: decoded.value,
      cut,
    } satisfies WitnessRead;
  });

const witnessOutcome = (witness: WitnessRead, intent: string): DesignationResult => {
  if (witness.status !== "FOUND") return { status: "UNKNOWN" };
  if (witness.intent !== intent) return { status: "IDENTITY_MISMATCH", cut: witness.cut };
  return {
    status: "APPLIED",
    revision: witness.revision,
    notification: witness.notification,
    cut: witness.cut,
  };
};

/** Only a missing subject or one valid pointer can establish a conflict. */
const conflictAt = (input: Designation, cut: Pin, query: PointQuery) =>
  Effect.gen(function* (): Effect.gen.Return<DesignationResult, LedgerError> {
    const rows = yield* query(scopeIri(input.scope), ["?current"], {
      "bus:currentRevision": "?current",
    });
    const values = Schema.decodeUnknownOption(PointerRows)(rows);
    if (Option.isNone(values) || values.value.length > 1) return { status: "UNKNOWN" };
    const current = values.value[0]?.[0] ?? null;
    if (current === input.expected || (current !== null && !validEntryId(current))) {
      return { status: "UNKNOWN" };
    }
    return { status: "CONFLICT", current, cut };
  });

const validId = Schema.is(OrientationId);
const validScope = (scope: Designation["scope"]) => {
  switch (scope.kind) {
    case "programme":
      return true;
    case "directory":
      return validId(scope.directory);
    case "concern":
      return validId(scope.directory) && validId(scope.concern);
  }
};
const invalidDesignation = () => new LedgerError({ message: "Invalid guarded designation input." });

// A matching revision alongside a second value is damaged, never a match.
const requireRevision = (subject: string, revision: string, other: string) => [
  { "@id": subject, "bus:currentRevision": revision },
  [
    "optional",
    { "@id": subject, "bus:currentRevision": other },
    ["filter", `(!= ${other} ${JSON.stringify(revision)})`],
  ],
  ["filter", `(not (bound ${other}))`],
];

const vacant = (subject: string, name: string) => [
  ["optional", { "@id": subject, [`?${name}Predicate`]: `?${name}Object` }],
  ["filter", `(not (bound ?${name}Object))`],
];

const publication = (input: Designation): GuardedAppend => {
  const subject = scopeIri(input.scope);
  const notification = { "@id": messageIri(input.notification.id) };
  const target =
    input.expected === null
      ? vacant(subject, "scope")
      : requireRevision(subject, input.expected, "?otherCurrent");
  const parent =
    input.scope.kind === "concern" && input.directoryRevision !== undefined
      ? requireRevision(
          scopeIri({ kind: "directory", directory: input.scope.directory }),
          input.directoryRevision,
          "?otherDirectory"
        )
      : [];
  return {
    where: [
      ...target,
      ...parent,
      ...vacant(witnessIri(input.operation), "witness"),
      ...vacant(revisionIri(input.operation), "revision"),
    ],
    ...(input.expected === null
      ? {}
      : { delete: { "@id": subject, "bus:currentRevision": input.expected } }),
    insert: [
      {
        "@id": subject,
        "bus:scopeKind": input.scope.kind,
        ...(input.scope.kind === "programme" ? {} : { "bus:directory": input.scope.directory }),
        ...(input.scope.kind === "concern" ? { "bus:concern": input.scope.concern } : {}),
        "bus:currentRevision": input.operation,
      },
      {
        "@id": revisionIri(input.operation),
        "@type": "bus:OrientationRevision",
        "bus:scope": { "@id": subject },
        "bus:record": input.record,
        ...(input.expected === null ? {} : { "bus:supersedes": input.expected }),
        "bus:notification": notification,
      },
      {
        "@id": witnessIri(input.operation),
        "@type": "bus:OrientationWitness",
        "bus:intent": input.intent,
        "bus:revision": input.operation,
        "bus:notification": notification,
      },
    ],
  };
};

export function makePublicationStore(
  ledger: Pick<Ledger["Service"], "guardedPoint" | "appendGuarded">
) {
  const readWitness = (operation: string): Effect.Effect<WitnessRead, LedgerError> =>
    validEntryId(operation)
      ? ledger
          .guardedPoint(undefined, (cut, query) => witnessAt(operation, cut, query))
          .pipe(Effect.catch(() => Effect.succeed({ status: "UNAVAILABLE" } as const)))
      : Effect.fail(invalidDesignation());

  const designate = Effect.fn("Ledger.designate")(function* (input: Designation, basis: Pin) {
    if (
      !validScope(input.scope) ||
      !validEntryId(input.operation) ||
      typeof input.intent !== "string" ||
      typeof input.record !== "string" ||
      (input.expected !== null && !validEntryId(input.expected)) ||
      input.expected === input.operation ||
      (input.directoryRevision !== undefined &&
        (input.scope.kind !== "concern" || !validEntryId(input.directoryRevision))) ||
      input.notification.kind !== "message" ||
      !validEntryId(input.notification.id) ||
      input.notification.id === input.operation
    )
      return yield* invalidDesignation();
    const acknowledged = yield* ledger.appendGuarded(input.notification, basis, publication(input));
    // A lost acknowledgement permits witness recovery at latest. A later pointer
    // cannot prove that the original attempt encountered a conflict.
    return yield* ledger
      .guardedPoint(acknowledged, (cut, query) =>
        Effect.gen(function* () {
          const witness = yield* witnessAt(input.operation, cut, query);
          if (acknowledged !== undefined && witness.status === "ABSENT") {
            return yield* conflictAt(input, cut, query);
          }
          return witnessOutcome(witness, input.intent);
        })
      )
      .pipe(Effect.catch(() => Effect.succeed({ status: "UNKNOWN" } as const)));
  });

  return { readWitness, designate };
}
