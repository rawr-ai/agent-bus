import { Effect, Schema } from "effect";
import { BulletinUpdate } from "../../../../../../../src/orientation-model.ts";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(BulletinUpdate);

export const bulletin = module.bulletin.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(
      errors.INVALID_QUERY({ message: "Invalid bulletin input.", data: {} })
    );
  return yield* context.orientation.bulletin(input).pipe(Effect.mapError(busFailure(errors)));
});
