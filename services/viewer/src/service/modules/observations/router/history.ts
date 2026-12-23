import { observationResult, unavailable } from "../model/errors";
import { module } from "../module";
export const history = module.history.effect(function* ({ context, input, errors }) {
  return yield* observationResult(context.observations.history(input), errors, unavailable(errors));
});
