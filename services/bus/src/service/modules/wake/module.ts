import { Context } from "effect";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { service } from "../../impl";

export const module = service.wake.use(({ context, next }) => {
  const { coordination, native, store } = context.deps;
  return next({
    context: {
      actor: context.invocation.actor,
      bus: coordination.bus,
      holds: coordination.holds,
      native,
      recentRecipients: Context.get(store.context, Ledger).recentRecipients,
    },
  });
});
