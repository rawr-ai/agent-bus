import { Context } from "effect";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { wakeOperations } from "../../../../../../src/participant-operations.ts";
import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";

export const module = service.wake.use(({ context, next }) => {
  const { native, store } = context.deps;
  return next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      actor: context.invocation.actor,
      wake: wakeOperations(context.scope.bus),
      bus: context.scope.bus,
      holds: context.scope.holds,
      native,
      recentRecipients: Context.get(store.context, Ledger).recentRecipients,
    },
  });
});
