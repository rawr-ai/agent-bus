import type { AddressPermits } from "@agent-bus/coordination/contract";
import { LedgerError, type NotJoined, type NotOwner } from "@agent-bus/protocol/errors";
import type {
  Entry,
  Ledger,
  LocatedSlice,
  MailboxCandidate,
  MailboxEvidence,
  Pin,
} from "@agent-bus/store/contract";
import { Effect } from "effect";
import { messageIri } from "./entry-identity.ts";
import { isFor, runOf, type Subscriber } from "./subscriptions";

/** Windows begin at the reader's actual position, including on tail replay. */
export const MAILBOX_WINDOW = 500;
export const closedThrough = (position: number, head: number) =>
  position + Math.floor((head - position) / MAILBOX_WINDOW) * MAILBOX_WINDOW;

export const incompleteMailbox = (t: number) =>
  new LedgerError({
    message: `The complete mailbox group at t=${t} could not be established; nothing was acknowledged.`,
  });

interface Group {
  readonly entries: Array<LocatedSlice["entries"][number]>;
  readonly candidates: Array<MailboxCandidate>;
}

const sameAudience = (expected: ReadonlyArray<string>, actual: ReadonlyArray<string>) => {
  const peers = new Set(expected);
  return peers.size === actual.length && actual.every((recipient) => peers.delete(recipient));
};

/**
 * Neither a valid carrier nor a typed subject is proof by itself. Reconcile the entire commit
 * before exposing any row in it; a later group cannot repair, or be offered past, a damaged one.
 */
const reconcile = (
  from: number,
  raw: LocatedSlice,
  typed: ReadonlyArray<MailboxCandidate>,
  subscriber: Subscriber
) => {
  const groups = new Map<number, Group>();
  const groupAt = (end: number) => {
    const group = groups.get(end) ?? { entries: [], candidates: [] };
    groups.set(end, group);
    return group;
  };
  // Check the whole range before admitting a prefix. A later type event
  // invalidates the original group, even with a one-message limit.
  const candidateAt = new Map<string, number | undefined>();
  for (const candidate of typed) {
    const { subject, end } = candidate;
    groupAt(end).candidates.push(candidate);
    candidateAt.set(subject, candidateAt.has(subject) ? undefined : end);
  }
  for (const entry of raw.entries) {
    // As with routing, check every encoding from the start of the type's
    // window through the cut. Include an encoding that decodes as a presence.
    const t = candidateAt.get(entry.subject);
    if (t !== undefined && entry.end !== t && entry.end > closedThrough(from, t - 1))
      candidateAt.delete(entry.subject);
    // Ordinary presence carriers share the encoding predicate but are not message candidates.
    if (entry.message.kind === "message" || t === entry.end) groupAt(entry.end).entries.push(entry);
  }
  const entries: Array<Entry> = [];
  for (const [end, { entries: encoded, candidates }] of [...groups].sort(([a], [b]) => a - b)) {
    const expected = new Map(candidates.map((candidate) => [candidate.subject, candidate]));
    if (expected.size !== candidates.length || expected.size !== encoded.length)
      return { entries, damage: end };
    for (const { message, subject } of encoded) {
      const candidate = expected.get(subject);
      const routing = candidate?.routing;
      if (
        routing === undefined ||
        message.kind !== "message" ||
        candidateAt.get(subject) !== end ||
        subject !== messageIri(message.id) ||
        routing.id !== message.id ||
        routing.from !== message.from ||
        !sameAudience(message.to, routing.to)
      ) {
        return { entries, damage: end };
      }
      expected.delete(subject);
    }
    for (const entry of encoded) {
      if (isFor(entry.message, subscriber)) entries.push({ message: entry.message, end });
    }
  }
  return { entries, damage: undefined };
};

type MailboxHistory = Pick<Ledger["Service"], "mailboxEvidenceAt">;

/** The subset of ledger reads needed for a non-consuming inspection. */
export type MailboxReader = MailboxHistory &
  Pick<Ledger["Service"], "readAt" | "nativeCommitFor" | "remoteWakeScan" | "sourceCommitAt">;

export interface MailboxBasis {
  readonly subscriber: Subscriber;
  readonly cut: Pin;
  readonly position: number;
  readonly positionOperation: string;
  readonly dispatchRevision?: string | null | undefined;
}

export const hintBasis = ({ subscriber, cut, positionOperation }: MailboxBasis) =>
  JSON.stringify([
    cut.incarnation,
    positionOperation,
    runOf(subscriber),
    subscriber.presence.topics,
  ]);

/** Writer capabilities shared with the mailbox service. Only an ACK may write. */
export interface MailboxAccess {
  readonly ledger: MailboxReader &
    Pick<
      Ledger["Service"],
      "presenceAt" | "mailboxAt" | "mailboxReceiptAt" | "appendMailboxAck" | "changes"
    >;
  readonly permits: Pick<AddressPermits, "exclusive">;
  readonly noSession: (address: string) => NotOwner;
  readonly ownedIn: (
    all: ReadonlyMap<string, Subscriber>,
    address: string,
    session: string | undefined
  ) => Effect.Effect<Subscriber, NotJoined | NotOwner>;
  readonly local: (subscriber: Subscriber) => boolean;
  readonly mailboxBasis: (
    subscriber: Subscriber,
    cut: Pin
  ) => Effect.Effect<MailboxBasis, LedgerError | NotJoined>;
  readonly pending: (basis: MailboxBasis) => ReturnType<typeof readMailboxSlice>;
  readonly rememberEmpty: (basis: MailboxBasis) => Effect.Effect<void, LedgerError>;
  readonly forgetHint: (address: string) => void;
  readonly touch: (address: string) => Effect.Effect<void>;
  readonly changeWaits: (address: string, delta: 1 | -1) => void;
}

/** An ordered, fully witnessed prefix at the same snapshot as authorization and membership. */
export const reconcileMailboxEvidence = Effect.fnUntraced(function* (
  { raw, typed }: MailboxEvidence,
  from: number,
  cut: Pin,
  subscriber: Subscriber
) {
  if (
    raw.next !== cut.head ||
    raw.entries.some(({ end }) => !Number.isSafeInteger(end) || end <= from || end > cut.head) ||
    typed.some(({ end }) => !Number.isSafeInteger(end) || end <= from || end > cut.head)
  )
    return yield* incompleteMailbox(cut.head);
  return {
    ...reconcile(from, raw, typed, subscriber),
    typed,
    borrowed: raw.borrowedPresence === true,
  };
});

export const readMailboxSlice = (
  ledger: MailboxHistory,
  from: number,
  cut: Pin,
  subscriber: Subscriber
) =>
  ledger.mailboxEvidenceAt(from, cut).pipe(
    Effect.flatMap((evidence) => reconcileMailboxEvidence(evidence, from, cut, subscriber)),
    Effect.map(({ entries, damage }) => ({ entries, damage }))
  );
