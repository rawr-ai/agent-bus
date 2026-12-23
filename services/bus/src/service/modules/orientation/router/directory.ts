import { Effect, Schema } from "effect";
import { DirectoryUpdate } from "../../../../../../../src/orientation-model.ts";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(DirectoryUpdate);

export const directory = module.directory.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(
      errors.INVALID_QUERY({ message: "Invalid directory input.", data: {} })
    );
  return yield* context.orientation.directory(input).pipe(Effect.mapError(busFailure(errors)));
});
