import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";

export const module = service.wake.use(({ context, next }) =>
  next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      actor: context.invocation.actor,
      wake: context.scope.wake,
    },
  })
);
