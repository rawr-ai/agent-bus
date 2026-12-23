import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const ack = module.ack.effect(function* ({ input, context, errors }) {
  return yield* context.mailbox.ack(input).pipe(Effect.mapError(busFailure(errors)));
});
