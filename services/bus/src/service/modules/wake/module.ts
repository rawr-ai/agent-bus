import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";
import { bindWakeEvidence } from "../../model/policy/paired-scan";

export const module = service.wake.use(({ context, next }) =>
  next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      actor: context.invocation.actor,
      wake: context.scope.wake,
      switchHome: context.scope.switchHome,
      scan: bindWakeEvidence(context.scope.ledger),
    },
  })
);
