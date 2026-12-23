import { Effect, Schema } from "effect";
import { ActivityInput } from "../../../../../../../src/participant-operations-contract.ts";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(ActivityInput);

export const activity = module.activity.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(
      errors.INVALID_QUERY({ message: "Invalid activity input.", data: {} })
    );
  return yield* context.messaging.activity(input).pipe(Effect.mapError(busFailure(errors)));
});
