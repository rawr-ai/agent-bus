import { NotOwner } from "@agent-bus/protocol/errors";
import { Effect } from "effect";
import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";
import { bindWakeEvidence } from "../../model/policy/paired-scan";

const localOnly = ({ address = "" }: { address?: string }) =>
  Effect.fail(new NotOwner({ address, message: "Native wake requires a local invocation." }));

export const module = service.wake.use(({ context, next }) =>
  next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      actor: context.invocation.actor,
      dispatch: context.station.dispatch,
      wake:
        context.invocation.installation === undefined
          ? context.scope.wake
          : {
              ...context.scope.wake,
              wake: () => localOnly({}),
              observeWake: localOnly,
              checkWakeBinding: localOnly,
            },
      scan: bindWakeEvidence(context.scope.ledger),
    },
  })
);
