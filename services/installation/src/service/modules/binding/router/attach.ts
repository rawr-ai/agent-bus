import { Effect } from "effect";
import { attachExistingLedger } from "../model/policy";
import { module } from "../module";

export const attach = module.attach.effect(function* ({ input, context, errors }) {
  yield* attachExistingLedger(context.files, context.history, input).pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
  return true as const;
});
