import { Effect } from "effect";
import { module } from "../module";

export const attach = module.attach.effect(function* ({ input, context, errors }) {
  yield* context.files
    .attach(input)
    .pipe(Effect.mapError((error) => errors[error._tag]({ message: error.message })));
  return true as const;
});
