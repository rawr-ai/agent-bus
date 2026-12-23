import { Effect } from "effect";
import { module } from "../module";

export const orient = module.orient.effect(function* ({ input, context, errors }) {
  return yield* context.upstream
    .orient(input)
    .pipe(Effect.mapError(({ message }) => errors.BUS_CALL({ message })));
});
