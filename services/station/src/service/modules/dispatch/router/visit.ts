import { module } from "../module.js";

export const visit = module.visit.effect(function* ({ input, context }) {
  const { station, authority } = context;
  if (!("visit" in station) || !authority || !("decide" in authority))
    return { visit: input.visit, posted: false, outcome: "failed" as const };
  return yield* station.visit(input, authority);
});
