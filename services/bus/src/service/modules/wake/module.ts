import { Context } from "effect";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";
import { makeWakeObserver, wakeOperations } from "./model/policy";

export const module = service.wake.use(({ context, next }) => {
  const { native, store } = context.deps;
  return next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      actor: context.invocation.actor,
      wake: wakeOperations(context.scope.bus.wake, makeWakeObserver(context.scope.wake)),
      bus: context.scope.bus,
      holds: context.scope.holds,
      native,
      recentRecipients: Context.get(store.context, Ledger).recentRecipients,
    },
  });
});
