import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const sparql = module.sparql.effect(function* ({ input, context, errors }) {
  return yield* context.queries.sparql(input).pipe(Effect.mapError(busFailure(errors)));
});
