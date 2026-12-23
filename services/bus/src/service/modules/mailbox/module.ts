import { mailboxOperations } from "../../../../../../src/mailbox-operations.ts";
import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";

export const module = service.mailbox.use(({ context, next }) =>
  next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      mailbox: mailboxOperations(context.deps.coordination.bus),
    },
  })
);
