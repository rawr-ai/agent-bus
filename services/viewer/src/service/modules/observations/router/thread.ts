import { observationResult, unavailable } from "../model/errors";
import { module } from "../module";
export const thread = module.thread.effect(function* ({ context, input, errors }) {
  return yield* observationResult(context.observations.thread(input), errors, unavailable(errors));
});
