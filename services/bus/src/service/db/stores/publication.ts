import { Effect, Option, Schema } from "effect";
import { LedgerError, MessageJson } from "../../../../../../src/domain.ts";
import {
  type Designation,
  type Ledger,
  messageIri,
  type PointQuery,
  revisionIri,
  scopeIri,
  validEntryId,
  witnessIri,
} from "../../../../../../src/Ledger.ts";
import type { Pin } from "../../../../../../src/Query.ts";
import type { DesignationResult, WitnessRead } from "../../model/policy/orientation-store";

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

export function makePublicationStore(ledger: Ledger["Service"]) {
  const readWitness = (operation: string): Effect.Effect<WitnessRead, LedgerError> =>
    validEntryId(operation)
      ? ledger
          .guardedPoint(undefined, (cut, query) => witnessAt(operation, cut, query))
          .pipe(Effect.catch(() => Effect.succeed({ status: "UNAVAILABLE" } as const)))
      : Effect.fail(new LedgerError({ message: "Invalid guarded designation input." }));

  const designate = Effect.fn("Ledger.designate")(function* (input: Designation, basis: Pin) {
    const acknowledged = yield* ledger.dispatchDesignation(input, basis);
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
