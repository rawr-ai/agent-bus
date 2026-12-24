import { Context } from "effect";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { service } from "../../impl";
import { makeMessaging, messagingOperations } from "./model/policy";

export const module = service.messaging.use(({ context, next }) => {
  const { coordination, store } = context.deps;
  const messaging = makeMessaging(
    context.scope.ownership,
    Context.get(store.context, Ledger),
    coordination.permits,
    context.scope.standing,
    context.deps.native.originFor
  );
  return next({ context: { messaging: messagingOperations(messaging) } });
});
