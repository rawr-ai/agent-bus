import { service } from "../../impl";
import { makeMessaging, messagingOperations } from "./model/policy";

export const module = service.messaging.use(({ context, next }) => {
  const { coordination } = context.deps;
  const messaging = makeMessaging(
    context.scope.ownership,
    context.scope.ledger,
    coordination.permits,
    context.scope.standing,
    context.deps.native.originFor,
    context.scope.noteDirect
  );
  return next({ context: { messaging: messagingOperations(messaging) } });
});
