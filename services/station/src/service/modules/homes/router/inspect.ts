import { inspectHome } from "../model/policy/index.js";
import { module } from "../module.js";

export const inspect = module.inspect.effect(function* ({ context: { home }, input }) {
  if (!home) return { status: "unresolved" } as const;
  return yield* inspectHome(home.journal, input.instanceId);
});
