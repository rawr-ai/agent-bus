import { Effect } from "effect";
import { module } from "../module.js";

const idle = { status: "idle" } as const;
const unresolved = { status: "unresolved" } as const;

export const dispatch = module.dispatch.effect(function* ({ context }) {
  const { station, authority } = context;
  if (!("executor" in station) || !authority || !("decide" in authority)) return unresolved;
  const { executor, binding, joinId } = station;
  return yield* Effect.gen(function* () {
    const pending = yield* executor.pending;
    let terminal;
    if (pending) {
      // Recovery can only retire the old attempt, even if new mail has arrived.
      terminal = yield* executor.recover(pending);
    } else {
      const observation = yield* authority.observe(binding, joinId);
      if (observation.status === "IDLE") return idle;
      if (observation.status !== "ACTION") return unresolved;
      terminal = yield* executor.execute(observation, (key) => authority.decide(key));
      if (terminal === "idle") return idle;
      if (!terminal) return unresolved;
    }
    const settlement = yield* authority.retire(terminal);
    if (settlement.status !== "CLOSED") return unresolved;
    yield* executor.settled(terminal.key);
    return { status: "retired", outcome: terminal.outcome } as const;
  }).pipe(Effect.catchTag("CodexError", () => Effect.succeed(unresolved)));
});
