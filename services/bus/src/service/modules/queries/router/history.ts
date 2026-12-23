import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const history = module.history.effect(function* ({ input, context, errors }) {
  return yield* context.queries.history(input).pipe(Effect.mapError(busFailure(errors)));
});
