import { messagingOperations } from "../../../../../../src/participant-operations.ts";
import { service } from "../../impl";

export const module = service.messaging.use(({ context, next }) => {
  return next({ context: { messaging: messagingOperations(context.deps.coordination.bus) } });
});
