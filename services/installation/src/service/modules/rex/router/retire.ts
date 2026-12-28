import { Effect } from "effect";
import { retire as retireSession } from "../model/policy";
import { module } from "../module";

export const retire = module.retire.effect(function* ({ input, context, errors }) {
  return yield* retireSession(context.installation, input).pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
