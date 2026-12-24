import { Effect } from "effect";
import { withRequestOrigin } from "../../../../../../../src/fluree-request-summary.ts";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const reconcile = module.reconcile.effect(function* ({ context, errors }) {
  if (context.actor !== "reconcile") return yield* Effect.fail(errors.FORBIDDEN());
  yield* context.wake.reconcile().pipe(
    context.withDeadlineLog,
    withRequestOrigin("codex_delivery"),
    Effect.tapError((error) => Effect.logWarning("Delivery cycle failed", error)),
    busFailure(errors)
  );
  return { scanned: true as const };
});
