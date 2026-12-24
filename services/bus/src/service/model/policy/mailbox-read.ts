import type { AddressPermits } from "@agent-bus/coordination/contract";
import { LedgerError, type NotJoined, type NotOwner } from "@agent-bus/protocol/errors";
import { Effect } from "effect";
import {
  type Entry,
  type Ledger,
  type LocatedSlice,
  type MailboxCandidate,
  messageIri,
} from "../../../../../../src/Ledger.ts";
import type { Pin } from "../../../../../../src/Query.ts";
import { isFor, runOf, type Subscriber } from "./subscriptions";

/** Windows begin at the reader's actual position, including on tail replay. */
export const MAILBOX_WINDOW = 500;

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
  for (const candidate of typed) groupAt(candidate.end).candidates.push(candidate);
  for (const entry of raw.entries) {
    // Ordinary presence carriers share the encoding predicate but are not message candidates.
    if (
      entry.message.kind === "message" ||
      groups.get(entry.end)?.candidates.some(({ subject }) => subject === entry.subject)
    )
      groupAt(entry.end).entries.push(entry);
  }
  const witnessed = new Set<string>();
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
        witnessed.has(subject) ||
        subject !== messageIri(message.id) ||
        routing.id !== message.id ||
        routing.from !== message.from ||
        !sameAudience(message.to, routing.to)
      ) {
        return { entries, damage: end };
      }
      expected.delete(subject);
      witnessed.add(subject);
    }
    for (const entry of encoded) {
      if (isFor(entry.message, subscriber)) entries.push({ message: entry.message, end });
    }
  }
  return { entries, damage: undefined };
};

type MailboxHistory = Pick<Ledger["Service"], "readAt" | "mailboxCandidatesAt">;

/** The subset of ledger reads needed for a non-consuming inspection. */
export type MailboxReader = MailboxHistory &
  Pick<Ledger["Service"], "nativeCommitFor" | "remoteWakeScan" | "sourceCommitAt">;

export interface MailboxBasis {
  readonly subscriber: Subscriber;
  readonly cut: Pin;
  readonly position: number;
  readonly positionOperation: string;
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
export const readMailboxEvidence = (
  ledger: MailboxHistory,
  from: number,
  cut: Pin,
  subscriber: Subscriber
) =>
  Effect.gen(function* () {
    const [raw, typed] = yield* Effect.all(
      [ledger.readAt(from, cut), ledger.mailboxCandidatesAt(from, cut)],
      { concurrency: 2 }
    );
    if (
      raw.next !== cut.head ||
      raw.entries.some(({ end }) => !Number.isSafeInteger(end) || end <= from || end > cut.head) ||
      typed.some(({ end }) => !Number.isSafeInteger(end) || end <= from || end > cut.head)
    )
      return yield* incompleteMailbox(cut.head);
    return {
      ...reconcile(raw, typed, subscriber),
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
  readMailboxEvidence(ledger, from, cut, subscriber).pipe(
    Effect.map(({ entries, damage }) => ({ entries, damage }))
  );
