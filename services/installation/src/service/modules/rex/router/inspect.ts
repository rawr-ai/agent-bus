import { Effect } from "effect";
import { inspect as inspectSession } from "../model/policy";
import { module } from "../module";

export const inspect = module.inspect.effect(function* ({ input, context, errors }) {
  return yield* inspectSession(context.installation, input).pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
