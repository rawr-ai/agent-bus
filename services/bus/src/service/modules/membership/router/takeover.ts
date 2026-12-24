import { TakeoverInput } from "@agent-bus/protocol/commands";
import { Effect, Schema } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(TakeoverInput);

export const takeover = module.takeover.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(
      errors.INVALID_QUERY({ message: "Invalid takeover input.", data: {} })
    );
  return yield* context.membership.takeover(input).pipe(busFailure(errors));
});
