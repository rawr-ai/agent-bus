import {
  eraSubject,
  invalidFence as invalid,
  Rows,
  readTerm,
  unavailableFence,
} from "@agent-bus/store/format";
import { Effect, Schema } from "effect";
import type { GuardedSource, Pin, StoreOpening } from "../../contract.ts";

/** Cache only immutable history for this opening. Always check the current
 * assertion and keep both cut checks under one bounded read for admission.
 * Guarded writes already check their own cut and use the inner proof. */
export const makeEraProof = ({
  at,
  history,
  bounded,
  checkEntryCut,
}: Pick<GuardedSource, "at" | "history" | "bounded" | "checkEntryCut">): Pick<
  StoreOpening["Service"],
  "ownershipEraAt"
> &
  Pick<GuardedSource, "eraAt"> => {
  const term = readTerm(at);
  let proved: { readonly era: number; readonly through: number } | undefined;
  const eraAt = (cut: Pin) =>
    Effect.gen(function* () {
      // History alone is not evidence of an active fact. Conversely a valid snapshot alone
      // cannot rule out a conflicting value that was added and removed between two reads.
      const prior = proved;
      const current = yield* term(eraSubject, "bus:presenceEra", cut);
      if (current.value !== "successor-1" || (prior && current.t !== prior.era))
        return yield* invalid();
      if (prior && cut.head <= prior.through) return current.t;
      const response = yield* history(
        prior ? prior.through + 1 : 1,
        cut.head,
        {
          select: ["?value", "?t", "?asserted", "?datatype"],
          where: [
            {
              "@id": eraSubject,
              "bus:presenceEra": { "@value": "?value", "@t": "?t", "@op": "?asserted" },
            },
            ["bind", "?datatype", "(datatype ?value)"],
          ],
          limit: 2,
        },
        "ownership"
      ).pipe(Effect.mapError(unavailableFence));
      const rows = yield* Schema.decodeUnknownEffect(Rows)(response).pipe(Effect.mapError(invalid));
      const row = rows[0];
      if (
        prior
          ? rows.length !== 0
          : rows.length !== 1 || !row || row[0] !== "successor-1" || row[1] !== current.t
      )
        return yield* invalid();
      // Concurrent calls may finish in reverse pin order.
      if (!proved || proved.through < cut.head) proved = { era: current.t, through: cut.head };
      return current.t;
    });
  return {
    eraAt,
    ownershipEraAt: (cut) =>
      bounded(
        Effect.gen(function* () {
          yield* checkEntryCut(1, cut);
          const era = yield* eraAt(cut);
          yield* checkEntryCut(1, cut);
          return era;
        })
      ).pipe(Effect.withSpan("Ledger.ownershipEraAt")),
  };
};
