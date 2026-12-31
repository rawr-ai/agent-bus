import { settleHome } from "../model/policy/index.js";
import { module } from "../module.js";

export const settle = module.settle.effect(function* ({ context: { home }, input }) {
  if (!home) return { status: "unresolved" } as const;
  return yield* settleHome(home.journal, home.inspection, input);
});
