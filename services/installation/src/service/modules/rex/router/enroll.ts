import { Effect } from "effect";
import { enroll as enrollSession } from "../model/policy";
import { module } from "../module";

export const enroll = module.enroll.effect(function* ({ input, context, errors }) {
  return yield* enrollSession(context.installation, input).pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
