import { service } from "../../impl";

export const module = service.mailbox.use(({ context, next }) =>
  next({
    context: {
      read: context.deps.coordination.bus.read,
    },
  })
);
