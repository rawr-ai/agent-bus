import { Effect } from "effect";
import { module } from "../module";

export const admit = module.admit.effect(function* ({ context, errors }) {
  if (!context.files.admit)
    return yield* Effect.fail(
      errors.InstallationError({ message: "First use requires the serve launcher." })
    );
  return yield* context.files.admit.pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
