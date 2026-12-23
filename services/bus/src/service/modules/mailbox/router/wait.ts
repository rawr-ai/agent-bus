import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const wait = module.wait.effect(function* ({ input, context, errors }) {
  return yield* context.mailbox
    .wait(input)
    .pipe(context.withDeadlineLog, Effect.mapError(busFailure(errors)));
});
