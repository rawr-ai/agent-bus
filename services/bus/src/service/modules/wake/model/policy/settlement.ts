import type { CodexConnections, RetirementRequest, SwitchStore } from "@agent-bus/native/contract";
import {
  acceptedId,
  inputDigest,
  marker,
  recoverable,
  type Submission,
} from "@agent-bus/protocol/home-journal";
import { Effect } from "effect";

type Case = Pick<RetirementRequest, "caseId" | "cohortId">;
type Binding = Omit<RetirementRequest, "caseId" | "cohortId" | "challenge">;

/** A pre-witness record has no cohort. Exit alone cannot settle a possible
 * removal, resume, untracked process or contradictory observation. */
export function recoveryCase(
  binding: Binding,
  scope: typeof marker.Type,
  reservations: readonly Submission[]
): Case | undefined {
  const { cohortId, revision } = scope;
  if (!cohortId || !recoverable(scope, reservations)) return;
  return {
    cohortId,
    caseId: inputDigest(JSON.stringify([binding, cohortId, revision])),
  };
}

/** CIM holds external admission closed even if this connection disappears.
 * Bus holds exclusive local retirement from before lookup through durable commit.
 * The probe inherits this descriptor so killing the writer cannot admit a second probe. */
export function settle<A>(
  store: SwitchStore,
  connection: CodexConnections,
  request: RetirementRequest,
  reservation: Submission | undefined,
  rows: readonly Submission[],
  current: () => boolean,
  commit: (queueId: string | undefined, authorized: () => boolean) => A
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const fd = yield* store.exclusive;
      if (!current()) return;
      const guard = yield* store.retirement(request);
      const authorized = () => current() && guard.current();
      if (!authorized()) return;
      let queueId: string | undefined;
      if (reservation) {
        if (!connection.recoverQueue) return;
        const items = yield* connection.recoverQueue(reservation.threadId, fd, authorized);
        queueId = acceptedId(reservation, items, rows);
        if (!queueId || !authorized()) return;
      }
      yield* guard.authorize;
      if (!authorized()) return;
      const result = commit(queueId, authorized);
      yield* guard.done;
      return result;
    })
  );
}
