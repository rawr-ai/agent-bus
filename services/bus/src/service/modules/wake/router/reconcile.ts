import { Effect } from "effect";
import { Bus } from "../../../../../../../src/Bus.ts";
import { deliverOnce } from "../../../../../../../src/codex.ts";
import { withRequestOrigin } from "../../../../../../../src/fluree-request-summary.ts";
import { module } from "../module";

export const reconcile = module.reconcile.effect(function* ({ context, errors }) {
  if (context.actor !== "reconcile") return yield* Effect.fail(errors.FORBIDDEN());
  const { native, bus, holds, recentRecipients } = context;
  yield* deliverOnce(native.openQueue, native.daemon, holds, recentRecipients).pipe(
    context.withDeadlineLog,
    Effect.provideService(Bus, bus),
    withRequestOrigin("codex_delivery"),
    Effect.tapError((error) => Effect.logWarning("Delivery cycle failed", error)),
    Effect.mapError(({ message }) => errors.LEDGER_ERROR({ message }))
  );
  return { scanned: true as const };
});
