import { LedgerError } from "@agent-bus/protocol/errors";
import { type Pin, QueryGateway } from "@agent-bus/store/contract";
import { Effect, Layer } from "effect";

/** Feed both the head-only and saved-page routes from the same scripted ledger. */
export const ledgerReads = (
  pin: Effect.Effect<Pin, LedgerError>,
  digest: (t: number) => Effect.Effect<string, LedgerError> = (t) => Effect.succeed(`fixture-${t}`)
): Pick<typeof QueryGateway.Service, "pin" | "inspect"> => ({
  pin,
  inspect: (requested) =>
    Effect.gen(function* () {
      const live = yield* pin;
      const t = requested ?? live.head;
      if (!Number.isSafeInteger(t) || t < 1 || t > live.head) return { pin: live };
      const commit = yield* digest(t);
      return { pin: live, snapshot: { cut: { head: t, incarnation: live.incarnation }, commit } };
    }),
});

/** Stores without a query engine refuse every route with the same public error. */
const unavailable = () =>
  Effect.fail(new LedgerError({ message: "Queries need the Fluree ledger." }));

export const unavailableQueries = Layer.succeed(
  QueryGateway,
  QueryGateway.of({
    pin: unavailable(),
    inspect: unavailable,
    jsonld: unavailable,
    sparql: unavailable,
  })
);
