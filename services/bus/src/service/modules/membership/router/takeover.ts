import { Effect, Schema } from "effect";
import { TakeoverInput } from "../../../../../../../src/participant-operations-contract.ts";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(TakeoverInput);

export const takeover = module.takeover.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(
      errors.INVALID_QUERY({ message: "Invalid takeover input.", data: {} })
    );
  return yield* context.membership.takeover(input).pipe(Effect.mapError(busFailure(errors)));
});
