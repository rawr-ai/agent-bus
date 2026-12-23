import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const checkWakeBinding = module.checkWakeBinding.effect(function* ({
  input,
  context,
  errors,
}) {
  return yield* context.wake.checkWakeBinding(input).pipe(Effect.mapError(busFailure(errors)));
});
