import { DirectoryUpdate } from "@agent-bus/protocol/orientation";
import { Effect, Schema } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(DirectoryUpdate);

export const directory = module.directory.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(
      errors.INVALID_QUERY({ message: "Invalid directory input.", data: {} })
    );
  return yield* context.orientation.directory(input).pipe(busFailure(errors));
});
