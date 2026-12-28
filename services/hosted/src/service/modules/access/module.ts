import { service } from "../../impl";
import { bindAccess } from "./model/policy";

export const module = service.access.use(({ context, next, signal }) => {
  const { invocation, deps } = context;
  const cancellation =
    signal && signal !== invocation.signal
      ? AbortSignal.any([signal, invocation.signal])
      : invocation.signal;
  return next({
    context: {
      access: bindAccess(deps.identity, invocation.identify, invocation.conversation, cancellation),
      resource: deps.identity?.resource,
      wake: deps.wake,
      watches: deps.watches,
      tool: invocation.tool,
      subscription: invocation.subscription,
      watch: invocation.watch,
      cancellation,
    },
  });
});
