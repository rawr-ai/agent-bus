import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const attention = module.attention.effect(function* ({ input, context, errors }) {
  return yield* context.mailbox.attention(input).pipe(context.withDeadlineLog, busFailure(errors));
});
