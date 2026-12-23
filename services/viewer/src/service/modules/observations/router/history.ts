import { Effect } from "effect";
import { unavailable } from "../model/errors";
import { module } from "../module";
export const history = module.history.effect(function* ({ context, input, errors }) {
  return yield* context.observations.history(input).pipe(Effect.mapError(unavailable(errors)));
});
