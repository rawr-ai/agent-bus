import { Context } from "effect";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { wakeOperations } from "../../../../../../src/participant-operations.ts";
import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";

export const module = service.wake.use(({ context, next }) => {
  const { coordination, native, store } = context.deps;
  return next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      actor: context.invocation.actor,
      wake: wakeOperations(coordination.bus),
      bus: coordination.bus,
      holds: coordination.holds,
      native,
      recentRecipients: Context.get(store.context, Ledger).recentRecipients,
    },
  });
});
