import { carrierBytes } from "@agent-bus/protocol/carrier";
import {
  InvalidQuery,
  LedgerError,
  type NotJoined,
  type NotOwner,
} from "@agent-bus/protocol/errors";
import { validSession } from "@agent-bus/protocol/identity";
import { READ_ID } from "@agent-bus/protocol/mailbox";
import { type Message } from "@agent-bus/protocol/messages";
import type { Pin } from "@agent-bus/store/contract";
import type { MailboxAck, MailboxFact } from "@agent-bus/store/mailbox";
import { Duration, Effect, Option, Stream } from "effect";
import {
  hintBasis,
  incompleteMailbox,
  type MailboxAccess,
  type MailboxBasis,
} from "../../../../model/policy/mailbox-read.ts";
import {
  mailboxPresenceRef,
  mailboxRunRef,
  mailboxServedDigest,
  mailboxTopicsDigest,
} from "../../../../model/policy/mailbox-record.ts";
import { latestPresences, runOf, type Subscriber } from "../../../../model/policy/subscriptions";
import { readAttention } from "./attention";
import { longestPrefix, type Prefix, servedPrefix } from "./prefix";
import { type ReadReceipt, readResult, servedCarrierBytes } from "./read-result";

/** An owner's read of its unread mail; every field after the session is optional. */
export interface ReadInput {
  readonly address: string;
  readonly session: string | undefined;
  /**
   * A lowercase UUIDv7 naming this read: a read that returns mail records its acknowledgement
   * under it, and calling again with it in the same run returns that batch and writes nothing.
   */
  readonly readId?: string | undefined;
  /** Return the unread mail and a receipt for `ack`, and write nothing. */
  readonly peek?: boolean | undefined;
  /** The most messages to return; a commit is never split. */
  readonly limit?: number | undefined;
  /** The most bytes of the complete public result carrier, receipt and nextReadId included. */
  readonly maxResultBytes?: number | undefined;
}

/** A wait for mail: a read that is never a peek, repeated as mail arrives. */
export interface WaitInput extends Omit<ReadInput, "peek"> {
  readonly timeoutSeconds?: number | undefined;
}

/** What a read returns: the batch, its receipt when it has mail, and an id for the next read. */
export interface ReadOutcome {
  readonly messages: ReadonlyArray<Message>;
  readonly receipt?: ReadReceipt;
  readonly nextReadId: string;
}

/** A peek's receipt as its caller hands it back to acknowledge it. */
export interface AckInput {
  readonly address: string;
  readonly session: string | undefined;
  readonly receipt: {
    readonly readId: string;
    readonly from: number;
    readonly through: number;
    readonly basis: { readonly ledger: string; readonly t: number };
    readonly served: { readonly count: number; readonly digest: string };
  };
}

/** What an acknowledgement recorded: the read receipt, and an id for the next read. */
export interface Acked {
  readonly receipt: ReadReceipt;
  readonly nextReadId: string;
}

interface MailboxPlan {
  readonly through: number;
  readonly messages: ReadonlyArray<Message>;
}

const invalidReadId = () =>
  new InvalidQuery({
    message:
      "readId must be a lowercase UUIDv7, such as a result's nextReadId. Nothing was changed.",
  });

export const makeMailboxReader = ({
  ledger,
  permits,
  noSession,
  ownedIn,
  local,
  mailboxBasis,
  touch,
  pending,
  rememberEmpty,
  forgetHint,
  changeWaits,
}: MailboxAccess) => {
  /**
   * The comparators for a receipt's identity witnesses, its run and its served subscription:
   * the one place that reads how a receipt records them.
   */
  type RecordedAck = Extract<MailboxFact, { kind: "ack" }>;
  const sameRun = (record: RecordedAck, subscriber: Subscriber) =>
    record.runRef === mailboxRunRef(runOf(subscriber));
  const servedUnder = (record: RecordedAck, subscriber: Subscriber) =>
    record.subscription.presenceRef === mailboxPresenceRef(subscriber.joinId) &&
    record.subscription.topicsDigest === mailboxTopicsDigest(subscriber.presence.topics);

  /** Writes one guarded acknowledgement of exactly `messages`; the caller settles the status. */
  const acknowledge = (
    { subscriber, cut, position }: MailboxBasis,
    { through, messages }: MailboxPlan,
    operation: string
  ) => {
    const address = subscriber.address;
    const record: MailboxAck = {
      version: 1,
      kind: "ack",
      operation,
      address,
      mode: "read",
      run: runOf(subscriber),
      from: position,
      through,
      dataCut: cut,
      subscription: {
        presenceId: subscriber.joinId,
        topicsDigest: mailboxTopicsDigest(subscriber.presence.topics),
      },
      servedCount: messages.length,
      servedDigest: mailboxServedDigest(messages.map(({ id }) => id)),
      carrierBytes: servedCarrierBytes(messages, position, through),
    };
    return Effect.map(ledger.appendMailboxAck(record, cut), (saved) => {
      if (saved.status === "APPLIED") forgetHint(address);
      return saved.status;
    });
  };

  const unestablished = () =>
    new LedgerError({
      message:
        "The read recorded under this readId could not be established; nothing was served or changed.",
    });

  /**
   * The read recorded under `readId` for `current`'s run, or undefined when none is. Anything
   * else recorded under it, another address's, a position that served no batch or an earlier
   * run's, is refused; a receipt the mailbox never referenced is not a recorded read.
   */
  const recordedRead = (current: Subscriber, readId: string, cut: Pin) =>
    Effect.gen(function* () {
      const found = yield* ledger.mailboxReceiptAt(current.address, readId, cut);
      if (found.status === "ABSENT") return undefined;
      if (found.status === "ADDRESS_MISMATCH") {
        return yield* new InvalidQuery({
          message:
            "This readId is recorded for another address, so this address cannot use it. Read with a new readId, such as your latest nextReadId. Nothing was changed.",
        });
      }
      if (found.status !== "FOUND") return yield* unestablished();
      const { record } = found;
      if (record.kind !== "ack" || record.mode !== "read") {
        return yield* new InvalidQuery({
          message:
            "This readId names a mailbox position that served no batch, so it can be neither replayed nor acknowledged. Read with a new readId. Nothing was changed.",
        });
      }
      if (!sameRun(record, current)) {
        return yield* new InvalidQuery({
          message:
            "This readId was recorded in an earlier run of this holding (a leave and rejoin, a replay or a takeover since), so it can be neither replayed nor acknowledged. Read with your latest nextReadId, or without one. Nothing was changed.",
        });
      }
      // The position at the receipt's commit matters, not which later reads moved the pointer.
      const original = yield* ledger.mailboxAt(current.address, {
        incarnation: cut.incarnation,
        head: found.t,
      });
      if (
        record.dataCut.incarnation !== cut.incarnation ||
        original.status !== "FOUND" ||
        original.current.t !== found.t ||
        original.current.record.operation !== readId
      ) {
        return yield* unestablished();
      }
      return record;
    });

  /** The joined subscriber in force for the address at a receipt's own cut, as it recorded it. */
  const servedSubscriber = (address: string, record: RecordedAck) =>
    Effect.gen(function* () {
      const read = yield* ledger.presenceAt(record.dataCut.head);
      const subscriber = latestPresences(read.entries).get(address);
      if (
        read.cut.incarnation !== record.dataCut.incarnation ||
        read.cut.head !== record.dataCut.head ||
        subscriber?.presence.status !== "joined" ||
        !servedUnder(record, subscriber)
      ) {
        return yield* unestablished();
      }
      return subscriber;
    });

  /**
   * Serves a recorded batch again, whole, writing nothing: reconstructed at its original cut
   * under the subscription it was served with, never from the scan hint, and matched exactly.
   */
  const replay = (record: RecordedAck, input: ReadInput, nextReadId: string) =>
    Effect.gen(function* () {
      const historical = yield* servedSubscriber(input.address, record);
      const { entries } = yield* servedPrefix(
        ledger,
        record.from,
        record.through,
        record.dataCut,
        historical
      );
      const messages = entries.map(({ message }) => message);
      if (
        messages.length !== record.servedCount ||
        mailboxServedDigest(messages.map(({ id }) => id)) !== record.servedDigest ||
        servedCarrierBytes(messages, record.from, record.through) !== record.carrierBytes
      ) {
        return yield* unestablished();
      }
      const receipt: ReadReceipt = {
        readId: record.operation,
        from: record.from,
        through: record.through,
        replayed: true,
      };
      const bytes = carrierBytes(readResult(messages, receipt, nextReadId));
      if (
        (input.limit !== undefined && messages.length > input.limit) ||
        (input.maxResultBytes !== undefined && bytes > input.maxResultBytes)
      ) {
        return yield* new InvalidQuery({
          message: `The batch recorded under this readId needs ${bytes} result bytes of allowance (including origin) and a limit of at least ${messages.length}; repeat the read with the same readId and limits that fit. Nothing was changed.`,
        });
      }
      return { messages, receipt, nextReadId } satisfies ReadOutcome;
    });

  /** A receipt can settle the earlier write only for a still-authorized caller at its lookup cut. */
  const settledRead = (basis: MailboxBasis, session: string | undefined, readId: string) =>
    Effect.gen(function* () {
      const { entries, cut } = yield* ledger.presenceAt();
      if (cut.incarnation !== basis.cut.incarnation || cut.head < basis.cut.head) return undefined;
      const prior = basis.subscriber;
      const current = yield* ownedIn(latestPresences(entries), prior.address, session);
      if (current.presence.runtime !== prior.presence.runtime || runOf(current) !== runOf(prior))
        return undefined;
      if (!local(current)) yield* mailboxBasis(current, cut);
      return yield* recordedRead(current, readId, cut);
    }).pipe(Effect.option, Effect.map(Option.getOrUndefined));

  const unconfirmedRead = (operation: string) =>
    new LedgerError({
      message: `The bus could not confirm this acknowledgement; it may have committed. Repeat the read with readId "${operation}": it returns this batch if it was recorded, or reads afresh if not.`,
    });

  /** The owner's read: ownership, the read id and the position are decided under the lock. */
  const readOnce = (input: ReadInput, onAcknowledge?: (operation: string) => void) =>
    Effect.gen(function* () {
      const { address, session, readId, limit, maxResultBytes } = input;
      if (!validSession(session)) return yield* noSession(address);
      if (readId !== undefined && !READ_ID.test(readId)) return yield* invalidReadId();
      const { entries: presence, cut } = yield* ledger.presenceAt();
      const subscriber = yield* ownedIn(latestPresences(presence), address, session);
      const basis = yield* mailboxBasis(subscriber, cut);
      yield* touch(address);
      const nextReadId = Bun.randomUUIDv7();
      if (readId !== undefined) {
        const recorded = yield* recordedRead(subscriber, readId, cut);
        if (recorded !== undefined) return yield* replay(recorded, input, nextReadId);
      }
      const { entries, damage } = yield* pending(basis);
      if (entries.length === 0) {
        if (damage !== undefined) return yield* incompleteMailbox(damage);
        yield* rememberEmpty(basis);
        return { messages: [], nextReadId } satisfies ReadOutcome;
      }
      // A caller's id names the acknowledgement; the bus mints one only when none is given.
      const operation = readId ?? Bun.randomUUIDv7();
      const messagesOf = (prefix: Prefix) =>
        entries.slice(0, prefix.count).map(({ message }) => message);
      const receiptOf = (prefix: Prefix): ReadReceipt => {
        const served = {
          readId: operation,
          from: basis.position,
          through: prefix.through,
          replayed: false,
        };
        return input.peek !== true
          ? served
          : {
              ...served,
              basis: { ledger: cut.incarnation, t: cut.head },
              served: {
                count: prefix.count,
                digest: mailboxServedDigest(messagesOf(prefix).map(({ id }) => id)),
              },
            };
      };
      const bytesOf = (prefix: Prefix) =>
        carrierBytes(readResult(messagesOf(prefix), receiptOf(prefix), nextReadId));
      const { chosen, first } = longestPrefix(
        entries,
        cut.head,
        limit,
        (prefix) => maxResultBytes === undefined || bytesOf(prefix) <= maxResultBytes
      );
      // A Fluree cursor names a commit, not a row. Never consume only part of one commit.
      if (chosen === undefined)
        return yield* new InvalidQuery({
          message: `The oldest unread messages cannot fit this read's limits without splitting a commit; the cursor was not advanced. Their first commit needs ${bytesOf(first)} result bytes of allowance (including origin) and a limit of at least ${first.count}. Use a reader with larger limits.`,
        });
      if (chosen.exhausted && damage !== undefined) return yield* incompleteMailbox(damage);
      const messages = messagesOf(chosen);
      const receipt = receiptOf(chosen);
      if (input.peek === true) return { messages, receipt, nextReadId } satisfies ReadOutcome;
      onAcknowledge?.(operation);
      const status = yield* acknowledge(basis, { through: chosen.through, messages }, operation);
      if (status === "APPLIED") return { messages, receipt, nextReadId } satisfies ReadOutcome;
      // The stored receipt decides: this read's own uncertain commit, or a racing call's.
      const stored = yield* settledRead(basis, session, operation);
      if (stored !== undefined) {
        if (
          stored.from === basis.position &&
          stored.through === chosen.through &&
          stored.dataCut.head === cut.head &&
          stored.servedDigest === mailboxServedDigest(messages.map(({ id }) => id))
        )
          return { messages, receipt, nextReadId } satisfies ReadOutcome;
        if (readId !== undefined) return yield* replay(stored, input, nextReadId);
      }
      switch (status) {
        case "CONFLICT":
          return yield* new LedgerError({
            message:
              "The holding or mailbox position changed during this read; nothing was acknowledged. Read again from its current position.",
          });
        case "IDENTITY_MISMATCH":
          return yield* new LedgerError({
            message: "This mailbox operation names a different recorded acknowledgement.",
          });
        case "UNKNOWN":
          return yield* unconfirmedRead(operation);
      }
    });

  const read = (
    input: ReadInput,
    onAcknowledge?: (operation: string) => void
  ): Effect.Effect<ReadOutcome, LedgerError | NotJoined | NotOwner | InvalidQuery> =>
    readOnce(input, onAcknowledge).pipe(
      permits.exclusive(input.address),
      Effect.withSpan("Bus.read")
    );

  const waitFor = Effect.fn("Bus.wait")(function* (input: WaitInput) {
    // Each pass is a whole read, so a read id recorded meanwhile is replayed, not reused.
    const { address, session, readId, limit, maxResultBytes, timeoutSeconds } = input;
    const request = { address, session, readId, limit, maxResultBytes };
    const ready = yield* read(request);
    if (ready.messages.length > 0 || timeoutSeconds === 0) return ready;
    let acknowledging: string | undefined;
    const once = read(request, (operation) => {
      acknowledging = operation;
    });
    const arrival = ledger.changes.pipe(
      Stream.mapEffect(() => once),
      Stream.filter((outcome) => outcome.messages.length > 0),
      Stream.runHead
    );
    if (timeoutSeconds === undefined) return Option.getOrElse(yield* arrival, () => ready);
    const arrived = yield* Effect.timeoutOption(arrival, Duration.seconds(timeoutSeconds));
    // Expiry interrupts the read. Once its write was attempted, an empty result would hide
    // a possible commit. Return the same recovery id as an unconfirmed acknowledgement.
    if (Option.isNone(arrived) && acknowledging !== undefined)
      return yield* unconfirmedRead(acknowledging);
    return Option.getOrElse(Option.flatten(arrived), () => ready);
  });
  // Open waits are counted so a refused join can say whether the holder is listening.
  const wait = (input: WaitInput) =>
    Effect.acquireUseRelease(
      Effect.sync(() => changeWaits(input.address, 1)),
      () => waitFor(input),
      () => Effect.sync(() => changeWaits(input.address, -1))
    );

  /**
   * Acknowledges exactly what a peek served. The receipt is checked, not trusted: the batch
   * is reconstructed at the peek's own cut, and the write is fenced on that cut, so any
   * presence or position written since the peek refuses it.
   */
  const ackOnce = (input: AckInput) =>
    Effect.gen(function* () {
      const { address, session, receipt } = input;
      if (!validSession(session)) return yield* noSession(address);
      if (!READ_ID.test(receipt.readId)) return yield* invalidReadId();
      const changed = () =>
        new InvalidQuery({
          message:
            "The holding, subscription or mailbox position changed since this peek; nothing was acknowledged. Peek again.",
        });
      const mismatched = () =>
        new InvalidQuery({
          message:
            "This receipt does not match the mail its peek served; nothing was acknowledged. Peek again.",
        });
      const { entries: presence, cut } = yield* ledger.presenceAt();
      const subscriber = yield* ownedIn(latestPresences(presence), address, session);
      const current = yield* mailboxBasis(subscriber, cut);
      yield* touch(address);
      const nextReadId = Bun.randomUUIDv7();
      const done = (replayed: boolean): Acked => ({
        receipt: {
          readId: receipt.readId,
          from: receipt.from,
          through: receipt.through,
          replayed,
        },
        nextReadId,
      });
      const records = (record: RecordedAck) =>
        record.from === receipt.from &&
        record.through === receipt.through &&
        record.dataCut.head === receipt.basis.t &&
        record.servedCount === receipt.served.count &&
        record.servedDigest === receipt.served.digest;
      if (receipt.basis.ledger !== cut.incarnation) {
        return yield* new InvalidQuery({
          message:
            "This receipt was read from a replaced ledger; nothing was acknowledged. Peek again.",
        });
      }
      const recorded = yield* recordedRead(subscriber, receipt.readId, cut);
      if (recorded !== undefined) {
        if (records(recorded)) return done(true);
        return yield* new InvalidQuery({
          message:
            "This readId already records a different batch; nothing was acknowledged. Peek again.",
        });
      }
      const peekCut: Pin = { incarnation: cut.incarnation, head: receipt.basis.t };
      if (
        !Number.isSafeInteger(peekCut.head) ||
        peekCut.head < 0 ||
        peekCut.head > cut.head ||
        current.position !== receipt.from
      )
        return yield* changed();
      const then = yield* ledger.presenceAt(peekCut.head);
      const peeked = latestPresences(then.entries).get(address);
      if (
        then.cut.head !== peekCut.head ||
        peeked?.presence.status !== "joined" ||
        peeked.joinId !== subscriber.joinId
      )
        return yield* changed();
      const basis = yield* mailboxBasis(peeked, peekCut);
      if (basis.position !== receipt.from) return yield* changed();
      const { entries, boundary } = yield* servedPrefix(
        ledger,
        receipt.from,
        receipt.through,
        peekCut,
        peeked
      );
      const messages = entries.map(({ message }) => message);
      if (
        !boundary ||
        messages.length === 0 ||
        messages.length !== receipt.served.count ||
        mailboxServedDigest(messages.map(({ id }) => id)) !== receipt.served.digest
      )
        return yield* mismatched();
      const status = yield* acknowledge(
        basis,
        { through: receipt.through, messages },
        receipt.readId
      );
      if (status === "APPLIED") return done(false);
      const stored = yield* settledRead(current, session, receipt.readId);
      if (stored !== undefined && records(stored)) return done(status !== "UNKNOWN");
      if (status === "UNKNOWN") {
        return yield* new LedgerError({
          message:
            "The bus could not confirm this acknowledgement; it may have committed. Repeat bus_ack with the same receipt.",
        });
      }
      return yield* changed();
    });

  const ack = (input: AckInput) =>
    ackOnce(input).pipe(permits.exclusive(input.address), Effect.withSpan("Bus.ack"));

  const attention = ({
    address,
    session,
    before,
  }: {
    address: string;
    session: string | undefined;
    before?: string | undefined;
  }) =>
    Effect.gen(function* () {
      if (!validSession(session)) return yield* noSession(address);
      const { entries: presence, cut } = yield* ledger.presenceAt();
      const subscriber = yield* ownedIn(latestPresences(presence), address, session);
      const basis = yield* mailboxBasis(subscriber, cut);
      return yield* readAttention(ledger, basis, hintBasis(basis), before);
    }).pipe(permits.exclusive(address), Effect.withSpan("Bus.attention"));

  return { read, wait, ack, attention };
};
