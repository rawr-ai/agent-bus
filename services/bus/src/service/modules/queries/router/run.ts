import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const run = module.run.effect(function* ({ input, context, errors }) {
  return yield* context.queries.run(input).pipe(Effect.mapError(busFailure(errors)));
});
