import type {
  CodexConnections,
  Queued,
  RetirementRequest,
  SwitchStore,
} from "@agent-bus/native/contract";
import { Effect, Schema } from "effect";
import { inputDigest, matchesAdd, type Submission } from "./inventory";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const counters = Schema.Struct({
  adds: count,
  removals: count,
  resumes: count,
  helpers: count,
});
export const clear = { adds: 0, removals: 0, resumes: 0, helpers: 0 };
export const marker = Schema.Struct({
  active: Schema.Boolean,
  unanswered: counters,
  revision: digest,
  comparisons: count,
  cohortId: Schema.NullOr(digest),
  hazard: Schema.NullOr(Schema.Literals(["remove", "resume", "unsupported", "conflict"])),
});
export const scopeKey = (instance: string) => "@scope:" + instance;
export const nonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");

type Case = Pick<RetirementRequest, "caseId" | "cohortId">;
type Binding = Omit<RetirementRequest, "caseId" | "cohortId" | "challenge">;

/** A pre-witness record has no cohort. Exit alone cannot settle a possible
 * removal, resume, untracked process or contradictory observation. */
export function recoveryCase(
  binding: Binding,
  scope: typeof marker.Type,
  reservations: readonly Submission[]
): Case | undefined {
  const { cohortId, hazard, unanswered, revision } = scope;
  if (
    !cohortId ||
    scope.comparisons ||
    hazard ||
    unanswered.removals ||
    unanswered.resumes ||
    reservations.length > 1 ||
    unanswered.adds > reservations.length
  )
    return;
  return {
    cohortId,
    caseId: inputDigest(JSON.stringify([binding, cohortId, revision])),
  };
}

/** Only one complete queue identity can satisfy a reservation. No terminal
 * projection, queue position or matching nudge text can supply its native ID. */
function acceptedId(row: Submission, items: readonly Queued[], rows: readonly Submission[]) {
  const found = items.filter((item) => item.clientUserMessageId === row.clientUserMessageId);
  const item = found[0];
  if (
    !item ||
    found.length !== 1 ||
    !matchesAdd(row, item) ||
    items.some(
      (other) =>
        other.id === row.clientUserMessageId ||
        other.clientUserMessageId === item.id ||
        (other !== item && other.id === item.id)
    ) ||
    rows.some(
      (other) =>
        other.queueId === item.id ||
        other.clientUserMessageId === item.id ||
        other.wake?.includes(item.id)
    )
  )
    return;
  return item.id;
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
