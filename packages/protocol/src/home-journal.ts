import { Schema } from "effect";
import { DesktopId, EnrolledHome } from "./switch.ts";

// The resident writer and the separate station open the same installation journal.
// These are record formats and evidence checks. Each service owns its transitions.
const homeId = EnrolledHome.fields.oldGenerationId;
/** An item waiting in a thread's queue: Codex's ids for it, which an edit keeps, and its text. */
export interface Queued {
  readonly id: string | undefined;
  readonly clientUserMessageId: string | undefined;
  /** True only for a single plain text input without spans or submission metadata. */
  readonly plainText: boolean;
  readonly text: string;
}

const opaque = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/));
export const validToken = Schema.is(opaque);
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const submission = Schema.Struct({
  threadId: opaque,
  clientUserMessageId: opaque,
  input: digest,
  /** Eligible message identities spent at one holding and read position by this reservation. */
  wake: Schema.optionalKey(Schema.NonEmptyArray(digest)),
  queueId: Schema.NullOr(opaque),
  execution: Schema.NullOr(
    Schema.Struct({ turnId: opaque, itemId: opaque, completed: Schema.Boolean })
  ),
});
export type Submission = typeof submission.Type;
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

export const data = Schema.Struct({
  history: Schema.Array(
    Schema.Struct({
      oldGenerationId: homeId,
      attemptId: homeId,
      receipt: Schema.optionalKey(homeId),
      replacementGenerationId: Schema.optionalKey(homeId),
    })
  ),
  submissions: Schema.Array(
    Schema.Struct({
      ...submission.fields,
      disposition: Schema.Literals([
        "reserved",
        "pending",
        "missing",
        "removed",
        "completed",
        "consumed",
      ]),
    })
  ),
});
export const reservations = Schema.fromJsonString(
  Schema.Struct({
    addresses: Schema.Array(Schema.NonEmptyString),
    sessions: Schema.Array(DesktopId),
  })
);

export const inputDigest = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Bind a queue observation as one unit. An edit can keep both IDs. */
export const matchesAdd = (sent: Submission, item: Queued): item is Queued & { id: string } =>
  validToken(item.id) &&
  item.id !== sent.clientUserMessageId &&
  item.clientUserMessageId === sent.clientUserMessageId &&
  item.plainText === true &&
  typeof item.text === "string" &&
  inputDigest(item.text) === sent.input &&
  (sent.queueId === null || item.id === sent.queueId);

/** Identifiers and coverage marks cannot be reused across this home's rows. */
export function validSubmissions(rows: (typeof data.Type)["submissions"], allowConsumed: boolean) {
  const ids = new Set<string>();
  for (const r of rows) {
    if (
      (r.queueId === null) !== (r.disposition === "reserved") ||
      (r.execution?.completed === true) !== (r.disposition === "completed") ||
      (r.disposition === "consumed"
        ? !allowConsumed || r.execution?.completed !== false
        : r.execution && !r.execution.completed && r.disposition !== "missing") ||
      !r.wake?.length
    )
      return false;
    for (const id of [r.clientUserMessageId, r.queueId, ...r.wake]) {
      if (id === null) continue;
      if (ids.has(id)) return false;
      ids.add(id);
    }
  }
  return true;
}

/** A missing lifetime witness or a different possible effect cannot be explained by an add. */
export function recoverable(scope: typeof marker.Type, reserved: readonly Submission[]) {
  const { cohortId, hazard, unanswered } = scope;
  return (
    !!cohortId &&
    scope.comparisons === 0 &&
    !hazard &&
    unanswered.removals === 0 &&
    unanswered.resumes === 0 &&
    reserved.length <= 1 &&
    unanswered.adds <= reserved.length
  );
}

/** Only one complete queue identity can satisfy a reservation. No terminal
 * projection, queue position or matching nudge text can supply its native ID. */
export function acceptedId(row: Submission, items: readonly Queued[], rows: readonly Submission[]) {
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
