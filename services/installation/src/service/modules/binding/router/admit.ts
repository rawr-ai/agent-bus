import { Effect } from "effect";
import { admitFirstUse } from "../model/policy";
import { module } from "../module";

export const admit = module.admit.effect(function* ({ context, errors }) {
  if (!context.history.firstUse)
    return yield* Effect.fail(
      errors.InstallationError({ message: "First use requires the serve launcher." })
    );
  return yield* admitFirstUse(context.files, context.history.firstUse).pipe(
    Effect.map((binding) => binding.incarnation),
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
