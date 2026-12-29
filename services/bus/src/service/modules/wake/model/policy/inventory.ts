import type { Queued } from "@agent-bus/native/contract";
import { Schema } from "effect";
import { homeId } from "./recovery";

const opaque = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/));
export const validToken = Schema.is(opaque);
const validClose = Schema.is(homeId);
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const seal = "@close";
export const conflict = "@conflict";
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
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(submission), {
  onExcessProperty: "error",
});

export const inputDigest = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** A renewal keeps the same run. Only the eligible message set and read position spend marks. */
export function wakeMarks(
  {
    address,
    session,
    runtime,
    installation,
    incarnation,
    run,
  }: import("@agent-bus/protocol/wake").WakeBinding,
  cursor: number,
  messages: readonly { readonly id: string }[]
) {
  const scope = inputDigest(
    JSON.stringify([address, session, runtime, installation, incarnation, run, cursor])
  );
  return messages.map(({ id }) => inputDigest(scope + id));
}

/** Bind a queue observation as one unit. An edit can keep both IDs. */
export const matchesAdd = (sent: Submission, item: Queued): item is Queued & { id: string } =>
  validToken(item.id) &&
  item.id !== sent.clientUserMessageId &&
  item.clientUserMessageId === sent.clientUserMessageId &&
  item.plainText === true &&
  typeof item.text === "string" &&
  inputDigest(item.text) === sent.input &&
  (sent.queueId === null || item.id === sent.queueId);

/** Observations normalized by the original connection, never supplied by a switch request. */
export type SenderFact = { readonly operationId: string; readonly threadId: string } & (
  | { readonly kind: "pending"; readonly item: Queued }
  | {
      readonly kind: "execution";
      readonly clientUserMessageId: string;
      readonly plainText: boolean;
      readonly text: string;
      readonly turnId: string;
      readonly itemId: string;
      readonly status: "inProgress" | "completed";
      readonly completedAt?: number;
    }
);

function consistent(rows: ReadonlyMap<string, Submission>) {
  const clients = new Set<string>();
  const queues = new Set<string>();
  const turns = new Set<string>();
  const spent = new Set<string>();
  for (const row of rows.values()) {
    for (const mark of row.wake ?? []) {
      if (spent.has(mark)) return false;
      spent.add(mark);
    }
    if (clients.has(row.clientUserMessageId)) return false;
    clients.add(row.clientUserMessageId);
    if (row.queueId !== null) {
      if (row.queueId === row.clientUserMessageId || queues.has(row.queueId)) return false;
      queues.add(row.queueId);
    }
    if (row.execution) {
      const key = JSON.stringify([row.threadId, row.execution.turnId]);
      if (turns.has(key)) return false;
      turns.add(key);
    }
  }
  return true;
}

export function restoreSubmissions(entries: ReadonlyArray<{ key: string; value: string }>) {
  const rows = new Map<string, Submission>();
  let closeId: string | undefined;
  let conflicted = false;
  for (const { key, value } of entries) {
    if (key === conflict) {
      if (conflicted || value !== "1") return;
      conflicted = true;
      continue;
    }
    if (key === seal) {
      if (closeId || !validClose(value)) return;
      closeId = value;
      continue;
    }
    const row = decode(value);
    if (!validToken(key) || rows.has(key) || row._tag === "None") return;
    rows.set(key, row.value);
  }
  if (consistent(rows)) return { rows, closeId, conflicted };
}

/** Only queue identity and linked execution facts survive this observation.
 * A previous pending or active classification can never stand in for a fresh one. */
export function inventory(
  previous: ReadonlyMap<string, Submission>,
  observations: ReadonlyArray<SenderFact>,
  unprovenRoutes: number | null
) {
  const rows = new Map(previous);
  const seen = new Map<string, SenderFact["kind"] | "overlap">();
  const changes = new Map<string, string>();
  let changedLiveItem = false;
  const counts = {
    acceptedPending: 0,
    unknownAdds: 0,
    activeExecution: 0,
    unknownExecution: 0,
    unprovenRoutes,
  };
  for (const fact of observations) {
    const op = fact.operationId;
    const row = previous.get(op);
    if (!row || row.threadId !== fact.threadId) return "conflict";
    const kind = seen.get(op);
    if (kind === "overlap" || kind === fact.kind) return "conflict";
    seen.set(op, kind ? "overlap" : fact.kind);
    const merged = rows.get(op) ?? row;
    let updated: Submission;
    if (fact.kind === "pending") {
      if (row.execution?.completed || !matchesAdd(row, fact.item)) return "conflict";
      updated = { ...merged, queueId: fact.item.id };
      counts.acceptedPending++;
    } else {
      const completed = fact.status === "completed";
      if (
        fact.kind !== "execution" ||
        fact.clientUserMessageId !== row.clientUserMessageId ||
        fact.plainText !== true ||
        typeof fact.text !== "string" ||
        inputDigest(fact.text) !== row.input ||
        !validToken(fact.turnId) ||
        !validToken(fact.itemId) ||
        (completed
          ? !Number.isSafeInteger(fact.completedAt) || !(fact.completedAt && fact.completedAt > 0)
          : fact.status !== "inProgress" || fact.completedAt !== undefined) ||
        (row.execution &&
          (row.execution.turnId !== fact.turnId ||
            (row.execution.completed && (!completed || row.execution.itemId !== fact.itemId))))
      )
        return "conflict";
      // Codex can reconstruct a new item ID when the live turn becomes history.
      // Pin the turn from first sight and the terminal item at completion. Two
      // different live projections need a fresh sample before drawing a conclusion.
      if (row.execution && !completed && row.execution.itemId !== fact.itemId)
        changedLiveItem = true;
      // Keep the first turn identity even if the add reply was lost. A turn
      // alone cannot prove a queue ID, and a different turn must never clear it.
      updated = { ...merged, execution: { turnId: fact.turnId, itemId: fact.itemId, completed } };
      if (!completed) counts.activeExecution++;
    }
    if (
      updated.queueId !== row.queueId ||
      updated.execution?.completed !== row.execution?.completed
    ) {
      rows.set(op, updated);
      changes.set(op, JSON.stringify(updated));
    }
  }
  if (!consistent(rows)) return "conflict";
  let retry = changedLiveItem;
  for (const [op, row] of rows) {
    const kind = seen.get(op);
    if (kind === "pending" && row.execution) return "conflict";
    // Dispatch can start before the row disappears. Keep the first physical
    // receipt and turn identity, but never establish completion from that sample.
    if (kind === "overlap") {
      retry = true;
      if (row.execution?.completed) {
        const held = { ...row, execution: { ...row.execution, completed: false } };
        rows.set(op, held);
        changes.set(op, JSON.stringify(held));
      }
    }
    if (row.queueId === null) counts.unknownAdds++;
    if (!kind && !row.execution?.completed && (row.queueId !== null || row.execution))
      counts.unknownExecution++;
  }
  return { counts: retry ? null : counts, rows, changes };
}
