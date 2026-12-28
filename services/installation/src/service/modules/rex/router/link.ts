import { Effect } from "effect";
import { link as linkSession } from "../model/policy";
import { module } from "../module";

export const link = module.link.effect(function* ({ input, context, errors }) {
  return yield* linkSession(context.installation, input).pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
