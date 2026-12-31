import { Effect } from "effect";
import { outstandingActions } from "../model/policy/index.js";
import { module } from "../module.js";

const unresolved = { status: "unresolved" } as const;
export const outstanding = module.outstanding.effect(function* ({ context }) {
  const { station } = context;
  if (!("store" in station)) return unresolved;
  return yield* outstandingActions(station.store).pipe(
    Effect.map((actions) => ({ status: "ok", actions }) as const),
    Effect.catchTag("CodexError", () => Effect.succeed(unresolved))
  );
});
