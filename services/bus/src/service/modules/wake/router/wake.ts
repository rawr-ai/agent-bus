import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const wake = module.wake.effect(function* ({ input, context, errors }) {
  return yield* context.wake
    .wake(input)
    .pipe(context.withDeadlineLog, Effect.mapError(busFailure(errors)));
});
