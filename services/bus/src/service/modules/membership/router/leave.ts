import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const leave = module.leave.effect(function* ({ input, context, errors }) {
  return yield* context.membership.leave(input).pipe(Effect.mapError(busFailure(errors)));
});
