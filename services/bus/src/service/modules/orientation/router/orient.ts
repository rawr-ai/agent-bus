import { Effect, Schema } from "effect";
import { OrientRequest } from "../../../../../../../src/orientation-model.ts";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(OrientRequest);

export const orient = module.orient.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(errors.INVALID_QUERY({ message: "Invalid orient input.", data: {} }));
  return yield* context.orientation.orient(input).pipe(Effect.mapError(busFailure(errors)));
});
