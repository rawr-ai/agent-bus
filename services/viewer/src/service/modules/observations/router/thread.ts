import { Effect } from "effect";
import { unavailable } from "../model/errors";
import { module } from "../module";
export const thread = module.thread.effect(function* ({ context, input, errors }) {
  return yield* context.observations.thread(input).pipe(Effect.mapError(unavailable(errors)));
});
