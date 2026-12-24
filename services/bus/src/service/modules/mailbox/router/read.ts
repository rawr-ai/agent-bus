import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const read = module.read.effect(function* ({ input, context, errors }) {
  return yield* context.mailbox.read(input).pipe(context.withDeadlineLog, busFailure(errors));
});
