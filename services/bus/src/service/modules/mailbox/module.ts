import { mailboxOperations } from "../../../../../../src/mailbox-operations.ts";
import { service } from "../../impl";

export const module = service.mailbox.use(({ context, next }) =>
  next({ context: { mailbox: mailboxOperations(context.deps.coordination.bus) } })
);
