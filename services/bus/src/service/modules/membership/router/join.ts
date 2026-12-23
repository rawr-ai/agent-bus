import { Effect, Schema } from "effect";
import { JoinInput } from "../../../../../../../src/participant-operations-contract.ts";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

const valid = Schema.is(JoinInput);

export const join = module.join.effect(function* ({ input, context, errors }) {
  if (!valid(input))
    return yield* Effect.fail(errors.INVALID_QUERY({ message: "Invalid join input.", data: {} }));
  return yield* context.membership.join(input).pipe(Effect.mapError(busFailure(errors)));
});
