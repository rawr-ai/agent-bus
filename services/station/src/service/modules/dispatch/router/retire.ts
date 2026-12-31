import { Effect } from "effect";
import { journal } from "../model/policy/index.js";
import { module } from "../module.js";

const unresolved = { status: "unresolved" } as const;
export const retire = module.retire.effect(function* ({ context, input }) {
  const { station, authority } = context;
  if (!("store" in station) || !authority) return unresolved;
  const { address, operation } = input;
  const saved = journal(station.store, address);
  return yield* Effect.gen(function* () {
    const key = yield* saved.pending;
    if (!key || key.operation !== operation) return unresolved;
    const terminal = yield* saved.recover(key);
    const settlement = yield* authority.retire(terminal);
    if (settlement.status !== "CLOSED") return unresolved;
    yield* saved.settled(terminal.key);
    return { status: "retired", outcome: terminal.outcome } as const;
  }).pipe(Effect.catchTag("CodexError", () => Effect.succeed(unresolved)));
});
