import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const publish = module.publish.effect(function* ({ input, context, errors }) {
  return yield* context.messaging.publish(input).pipe(Effect.mapError(busFailure(errors)));
});
