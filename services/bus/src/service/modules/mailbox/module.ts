import { service } from "../../impl";

export const module = service.mailbox.use(({ context, next }) =>
  next({
    context: {
      read: context.deps.coordination.bus.read,
      deliver: context.deps.coordination.bus.deliver,
      enqueue: context.invocation.enqueue,
    },
  })
);
