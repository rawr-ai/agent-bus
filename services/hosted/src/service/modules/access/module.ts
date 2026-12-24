import { service } from "../../impl";

export const module = service.access.use(({ context, next }) =>
  next({
    context: {
      accounts: context.deps.identity.accounts,
      resource: context.deps.identity.resource,
      identify: context.invocation.identify,
      conversation: context.invocation.conversation,
      cancellation: context.invocation.signal,
    },
  })
);
