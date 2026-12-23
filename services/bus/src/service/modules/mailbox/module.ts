import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";
import { mailboxOperations, makeMailboxReader } from "./model/policy";

export const module = service.mailbox.use(({ context, next }) =>
  next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      mailbox: mailboxOperations(makeMailboxReader(context.scope.bus.mailbox)),
    },
  })
);
