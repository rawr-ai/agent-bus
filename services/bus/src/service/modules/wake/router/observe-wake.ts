import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const observeWake = module.observeWake.effect(function* ({ input, context, errors }) {
  return yield* context.wake.observeWake(input).pipe(context.withDeadlineLog, busFailure(errors));
});
