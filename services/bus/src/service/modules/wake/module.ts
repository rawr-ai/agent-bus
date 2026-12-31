import { NotOwner } from "@agent-bus/protocol/errors";
import { Effect } from "effect";
import { service } from "../../impl";
import { withDeadlineLog } from "../../model/errors";
import { bindWakeEvidence } from "../../model/policy/paired-scan";
import { wakeOperations } from "./model/policy";

const localOnly = ({ address }: { address: string }) =>
  Effect.fail(new NotOwner({ address, message: "Native wake requires a local invocation." }));

export const module = service.wake.use(({ context, next }) => {
  const { observer, ...resident } = context.scope.wake;
  const access =
    context.invocation.installation === undefined
      ? observer
      : { observeWake: localOnly, checkWakeBinding: localOnly };
  return next({
    context: {
      withDeadlineLog: withDeadlineLog(context.deps.telemetry),
      actor: context.invocation.actor,
      dispatch: context.station.dispatch,
      wake: { ...resident, ...wakeOperations(context.station.sessionWake, access) },
      scan: bindWakeEvidence(context.scope.ledger),
    },
  });
});
