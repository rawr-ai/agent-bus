import { hostname } from "node:os";
import type { AddressPermits } from "@agent-bus/coordination/contract";
import { Context, Deferred, Duration, Effect, Exit, Option, Stream } from "effect";
import {
  LedgerError,
  latestPresences,
  type Message,
  type NotJoined,
  NotOwner,
  Origin,
  type Subscriber,
  validSession,
} from "./domain.ts";
import { type Entry, type Ledger, NativePresenceRead } from "./Ledger.ts";
import {
  hintBasis,
  type MailboxAccess,
  type MailboxBasis,
  type MailboxReader,
} from "./mailbox-read.ts";
import { advancingWakeReader, encodeProof } from "./native-wake.ts";
import type { Pin } from "./Query.ts";

/** Process-wide retained routing bytes and keys for native Codex wake. */
const MAX_NATIVE_WAKE_PROOF_BYTES = 512 * 1024;

/**
 * A subscriber as it is under its address's lock, and its unread messages that may wake it, with
 * what a wake needs to tell new mail from mail it already rang for: the ids of all the
 * subscriber's unread mail, held back or not, and its read position.
 */
type WakeMessage = Pick<Message, "id" | "ts" | "to" | "pierce">;
interface DeliveryEntry<M extends WakeMessage> {
  readonly end: number;
  readonly message: M;
}

export interface Pending<M extends WakeMessage = Message> {
  readonly subscriber: Subscriber;
  readonly messages: ReadonlyArray<M>;
  readonly unread: ReadonlyArray<string>;
  readonly cursor: number;
}
export type WakePending = Pending<WakeMessage>;

/** What a wake rang for: the eligible mail, while it stays unread, and the read position then. */
export interface Coverage {
  readonly rung: ReadonlyArray<string>;
  readonly cursor: number;
}

export type CoverageSince = (previous: Coverage | undefined) => {
  readonly news: boolean;
  readonly coverage: Coverage;
};

/** What a session's wake wait found. */
export interface Woken {
  /** The session's addresses with eligible unread mail, including unchanged mail when fresh. */
  readonly addresses: ReadonlyArray<string>;
  /** Whether the session has an address eligible for this installation's Claude wake. */
  readonly owns: boolean;
  /** A newer wait from the same session ended this one. */
  readonly superseded: boolean;
}

interface DeliveryOptions<E> {
  readonly accepts?: (subscriber: Subscriber) => boolean;
  readonly idle?: (subscriber: Subscriber) => Effect.Effect<void, E>;
}

export class Bus extends Context.Service<
  Bus,
  {
    /** Runs a publisher operation under the same ownership lock as ordinary sends. */
    readonly withOwner: <A, E>(
      address: string,
      session: string | undefined,
      action: (owner: Subscriber) => Effect.Effect<A, E>
    ) => Effect.Effect<A, E | LedgerError | NotJoined | NotOwner>;
    readonly peers: Effect.Effect<ReadonlyArray<Subscriber>, LedgerError>;
    readonly localPeers: Effect.Effect<ReadonlyArray<Subscriber>, LedgerError>;
    /**
     * Hands an address's unread messages to `nudge`, and marks none of them
     * read: only the owner's read does. With nothing for the subscriber, it
     * remembers the empty scan in this process without acknowledging it. Joins,
     * leaves, reads and nudges for one address run one at a time, so a nudge
     * acts on the subscriber's current state. Nonlocal joins and joins `accepts`
     * rejects do not access a cursor or invoke a callback. Returns what `nudge` returns, or
     * undefined when it had nothing to act on, in which case `idle`, if given,
     * runs for the subscriber, still under the lock. Unread mail the wake law
     * suppresses (inactivity, mutes) is handed over only alongside mail that
     * wakes; with none that wakes, it returns undefined without `idle`, and
     * nothing is passed over. This is the native deliverers' path; sessions
     * read through `take` and `wait`, unfiltered.
     */
    readonly deliver: <A, E, E2 = never>(
      address: string,
      nudge: (pending: Pending) => Effect.Effect<A, E>,
      options?: DeliveryOptions<E2>
    ) => Effect.Effect<A | undefined, LedgerError | NotJoined | E | E2>;
    /** The same delivery decision with only the fields the native wake needs. */
    readonly deliverWake: <A, E, E2 = never>(
      address: string,
      nudge: (pending: WakePending, coverageSince: CoverageSince) => Effect.Effect<A, E>,
      options?: DeliveryOptions<E2>
    ) => Effect.Effect<A | undefined, LedgerError | NotJoined | E | E2>;
    /**
     * Waits until an address `session` owns has unread mail, first to newest,
     * other than what it was last woken for, or the timeout, and returns those
     * addresses. It marks nothing read and, like `deliver`, passes over what
     * isn't the subscriber's mail. A newer wait from the same session ends this
     * one. This is the path of the hook that wakes Claude sessions.
     */
    readonly wake: (
      session: string | undefined,
      timeoutSeconds: number,
      /** A compact hook may ring unchanged unread mail; that hook exits after one response. */
      fresh?: boolean
    ) => Effect.Effect<Woken, LedgerError | NotOwner>;
  }
>()("agent-bus/Bus") {}

/** Optional origin metadata must not hold the address lock for seconds
 * when the OS stalls Git while opening a working directory. */
const GIT_TIMEOUT = Duration.millis(250);

/**
 * Runs git in a directory, or returns undefined when it is not a repo, no
 * longer exists, or takes longer than GIT_TIMEOUT.
 */
const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise(async (signal) => {
    const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", signal });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const text = out.trim();
    return code === 0 && text !== "" ? text : undefined;
  }).pipe(
    Effect.timeout(GIT_TIMEOUT),
    Effect.orElseSucceed(() => undefined)
  );

/**
 * Where an entry was written: this machine, and the session's directory with
 * its repo and branch. They are optional metadata for queries: a branch can't
 * be recovered once its worktree or branch is gone.
 */
export const originFor = Effect.fn("Bus.originFor")(function* (
  cwd: string | undefined,
  hostOf = hostname
) {
  if (cwd === undefined) return new Origin({ host: hostOf() });
  const repo = yield* git(cwd, ["rev-parse", "--show-toplevel"]);
  const branch = repo === undefined ? undefined : yield* git(cwd, ["branch", "--show-current"]);
  return new Origin({
    host: hostOf(),
    cwd,
    ...(repo === undefined ? {} : { repo }),
    ...(branch === undefined ? {} : { branch }),
  });
});

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  value === undefined ? {} : { [key]: value };

/** What an address's owner was last woken for: its join, and the mail that wake covered. */
export interface Mark {
  readonly joinId: string;
  readonly coverage: Coverage;
}

/** An address's mark as a wake read it under the address's lock, and the mark it would move to. */
export interface Moved {
  readonly address: string;
  readonly previous: Mark | undefined;
  readonly mark: Mark;
  /** Whether the mail is news against `previous` (see `cover`). */
  readonly news: boolean;
}

/**
 * Moves the marks a wake read, in one step, and returns their addresses. It
 * skips a mark another wake has moved since it was read (the new owner's,
 * after a takeover), and, unless fresh, one already at the unread mail read.
 * Each move is added to `moved`, so a result that is never returned can be undone.
 */
export const commitMarks = (
  woken: Map<string, Mark>,
  found: ReadonlyArray<Moved>,
  moved: Array<Moved>,
  fresh = false
): Array<string> => {
  const addresses: Array<string> = [];
  for (const read of found) {
    const { address, previous, mark } = read;
    if (woken.get(address) !== previous) continue;
    if (!fresh && !read.news) continue;
    moved.push(read);
    woken.set(address, mark);
    addresses.push(address);
  }
  return addresses;
};

/** Puts back the marks a wake moved but didn't return, unless another wake has moved them since. */
export const restoreMarks = (
  woken: Map<string, Mark>,
  moved: ReadonlyArray<Moved>,
  returned: ReadonlyArray<string>
) => {
  for (const { address, previous, mark } of moved) {
    if (returned.includes(address) || woken.get(address) !== mark) continue;
    if (previous === undefined) woken.delete(address);
    else woken.set(address, previous);
  }
};

type WakeRules = {
  readonly eligibleOf: <M extends WakeMessage>(
    subscriber: Subscriber,
    entries: ReadonlyArray<DeliveryEntry<M>>,
    cut: Pin
  ) => Effect.Effect<ReadonlyArray<M>, LedgerError>;
  readonly cover: (
    covered: Coverage | undefined,
    pending: WakePending
  ) => { readonly news: boolean; readonly coverage: Coverage };
};

/** Capabilities borrowed by the remaining wake and orientation operations. */
type WriterOwnership = Pick<MailboxAccess, "local" | "touch" | "noSession" | "changeWaits"> &
  Pick<Bus["Service"], "peers" | "localPeers"> & {
    readonly owned: (
      address: string,
      session: string | undefined
    ) => Effect.Effect<Subscriber, LedgerError | NotJoined | NotOwner>;
    readonly recordHook: (session: string) => void;
  };

type DeliveryAccess = Pick<MailboxAccess, "mailboxBasis" | "rememberEmpty"> & {
  readonly pendingStart: (basis: MailboxBasis) => Effect.Effect<number>;
  readonly wholeRead: (
    basis: MailboxBasis,
    start?: number
  ) => Effect.Effect<ReadonlyArray<Entry>, LedgerError>;
  readonly nativeCommitMatches: (cut: Pin, expected: string) => Effect.Effect<boolean>;
  readonly confirmNativeCut: (cut: Pin) => Effect.Effect<void, LedgerError>;
};

export const makeBus = (
  ownership: WriterOwnership,
  { eligibleOf, cover }: WakeRules,
  ledger: MailboxReader &
    Pick<Ledger["Service"], "mailboxRouteSubjectsAt" | "presenceAt" | "changes">,
  permits: AddressPermits,
  {
    mailboxBasis,
    pendingStart,
    wholeRead,
    rememberEmpty,
    nativeCommitMatches,
    confirmNativeCut,
  }: DeliveryAccess
) => {
  const { peers, localPeers, local, touch, noSession, owned, recordHook, changeWaits } = ownership;
  const withOwner = <A, E>(
    address: string,
    session: string | undefined,
    action: (owner: Subscriber) => Effect.Effect<A, E>
  ) =>
    owned(address, session).pipe(
      Effect.flatMap(action),
      permits.claiming(address),
      Effect.withSpan("Bus.withOwner")
    );

  // Retain only routing proof for the current native cut across all addresses.
  // Eligibility and queue coverage still run on every pass.
  const wakeProofs = new Map<string, Uint8Array>();
  let proofCut: string | undefined;
  let proofBytes = 0;
  const advancing =
    ledger.mailboxRouteSubjectsAt === undefined
      ? undefined
      : advancingWakeReader(
          ledger,
          ledger.mailboxRouteSubjectsAt,
          nativeCommitMatches,
          MAX_NATIVE_WAKE_PROOF_BYTES
        );
  const wakeEntries = (basis: MailboxBasis) =>
    Effect.gen(function* () {
      if (advancing !== undefined) return yield* advancing(basis, hintBasis(basis));
      const { cut, subscriber } = basis;
      const start = yield* pendingStart(basis);
      const native = ledger.nativeCommitFor?.(cut);
      const key =
        native === undefined ? undefined : JSON.stringify([cut.incarnation, cut.head, native]);
      if (key !== proofCut) {
        wakeProofs.clear();
        proofBytes = 0;
        proofCut = key;
      }
      const readKey = JSON.stringify([subscriber.address, hintBasis(basis), start]);
      const previous = wakeProofs.get(readKey);
      if (previous !== undefined) {
        return JSON.parse(new TextDecoder().decode(previous)) as ReadonlyArray<
          DeliveryEntry<WakeMessage>
        >;
      }
      const entries = yield* wholeRead(basis, start);
      const routing: ReadonlyArray<DeliveryEntry<WakeMessage>> = entries.map(
        ({ end, message: { id, ts, to, pierce } }) => ({
          end,
          message: { id, ts, to, ...optional("pierce", pierce) },
        })
      );
      if (native !== undefined && routing.length > 0 && proofBytes < MAX_NATIVE_WAKE_PROOF_BYTES) {
        const keyBytes = Buffer.byteLength(readKey, "utf8");
        const encoded = encodeProof(routing, MAX_NATIVE_WAKE_PROOF_BYTES - keyBytes - proofBytes);
        if (
          encoded !== undefined &&
          (yield* nativeCommitMatches(cut, native)) &&
          key === proofCut &&
          !wakeProofs.has(readKey) &&
          proofBytes + keyBytes + encoded.byteLength <= MAX_NATIVE_WAKE_PROOF_BYTES
        ) {
          wakeProofs.set(readKey, encoded);
          proofBytes += keyBytes + encoded.byteLength;
        }
      }
      return routing;
    }).pipe(Effect.withSpan("Bus.wakeEntries"));

  const deliverWith =
    <M extends WakeMessage>(
      read: (basis: MailboxBasis) => Effect.Effect<ReadonlyArray<DeliveryEntry<M>>, LedgerError>,
      confirm: (cut: Pin) => Effect.Effect<void, LedgerError> = () => Effect.void,
      shareEmpty = true
    ) =>
    <A, E, E2 = never>(
      address: string,
      nudge: (pending: Pending<M>, coverageSince: CoverageSince) => Effect.Effect<A, E>,
      { accepts, idle }: DeliveryOptions<E2> = {}
    ) =>
      Effect.gen(function* () {
        // Discovery is not authority: membership, position and mail are all read at this cut.
        const { entries: presence, cut } = yield* ledger.presenceAt();
        const subscriber = latestPresences(presence).get(address);
        if (
          subscriber?.presence.status !== "joined" ||
          !local(subscriber) ||
          accepts?.(subscriber) === false
        ) {
          return undefined;
        }
        const basis = yield* mailboxBasis(subscriber, cut);
        const entries = yield* read(basis);
        if (entries.length > 0) {
          const eligible = yield* eligibleOf(subscriber, entries, cut);
          yield* confirm(cut);
          if (eligible.length > 0) {
            const pending = {
              subscriber,
              messages: eligible,
              unread: entries.map((entry) => entry.message.id),
              cursor: basis.position,
            };
            return yield* nudge(pending, (previous) => cover(previous, pending));
          }
          // Suppressed: nothing wakes it, and its unread mail stays unread and unacknowledged.
          return undefined;
        }
        yield* confirm(cut);
        if (shareEmpty) yield* rememberEmpty(basis);
        if (idle !== undefined) yield* idle(subscriber);
        return undefined;
      }).pipe(permits.exclusive(address), Effect.withSpan("Bus.deliver"));
  const deliver = deliverWith(wholeRead);
  const deliverWake = deliverWith(wakeEntries, confirmNativeCut, advancing === undefined);
  const deliverClaude: typeof deliverWake =
    advancing === undefined
      ? deliver
      : (address, nudge, options) =>
          deliverWake(address, nudge, options).pipe(
            Effect.provideService(NativePresenceRead, true)
          );

  /** Per address, the join and the unread mail (first to newest) its owner was last woken for. */
  const woken = new Map<string, Mark>();
  /** Each session's current wake wait; a newer one ends it. */
  const wakers = new Map<string, Deferred.Deferred<void>>();

  const settled = (found: Woken) => found.addresses.length > 0 || !found.owns || found.superseded;
  const timedOut: Woken = { addresses: [], owns: true, superseded: false };
  const superseded: Woken = { addresses: [], owns: true, superseded: true };

  /**
   * The session's addresses, joined from this machine as Claude, whose unread
   * mail isn't what they were last woken for. New mail, or a partial read,
   * changes it; a fresh compact hook can also ring for unchanged unread mail.
   * The reads, under each address's lock, can be interrupted, and an address
   * whose read fails is skipped for this pass, keeping its mark. The marks then
   * move in one step, only while this is still the session's wait. Each
   * address it covers counts as an open wait (`counted`), as a `bus_wait`
   * does, so a refused join can tell a live holder from a dead one.
   */
  const wakeable = (
    session: string,
    mine: Deferred.Deferred<void>,
    moved: Array<Moved>,
    counted: Set<string>,
    fresh: boolean
  ) =>
    Effect.gen(function* () {
      const eligible = (peer: Subscriber) =>
        peer.presence.runtime === "claude" && peer.presence.session === session;
      // Share only discovery. Each holder and its unread mail are checked anew under lock.
      const owned = (yield* localPeers.pipe(
        Effect.provideService(NativePresenceRead, true)
      )).filter(eligible);
      const found: Array<Moved> = [];
      for (const peer of owned) {
        yield* touch(peer.address);
        if (!counted.has(peer.address)) {
          counted.add(peer.address);
          changeWaits(peer.address, 1);
        }
        const unread = yield* deliverClaude(
          peer.address,
          (found, coverageSince) => {
            const { subscriber } = found;
            // The mark as it was under the lock: if it has moved by the commit (another
            // owner's wake, after a takeover), this reading is stale and is dropped.
            const previous = woken.get(subscriber.address);
            const { news, coverage } = coverageSince(
              previous?.joinId === subscriber.joinId ? previous.coverage : undefined
            );
            return Effect.succeed({
              address: subscriber.address,
              previous,
              mark: { joinId: subscriber.joinId, coverage },
              news,
            });
          },
          { accepts: eligible }
        ).pipe(
          // A join without an established mailbox, or a failing read,
          // leaves this address for a later pass rather than holding up the others.
          Effect.catchTags({
            NotJoined: (error) => Effect.as(skipped(peer.address, error), undefined),
            LedgerError: (error) => Effect.as(skipped(peer.address, error), undefined),
          })
        );
        if (unread !== undefined) found.push(unread);
      }
      return yield* Effect.sync(
        (): Woken =>
          wakers.get(session) === mine
            ? {
                addresses: commitMarks(woken, found, moved, fresh),
                owns: owned.length > 0,
                superseded: false,
              }
            : superseded
      );
    });

  const skipped = (address: string, error: { readonly message: string }) =>
    Effect.logWarning(`Not waking ${address} this pass: ${error.message}`);

  const wake = (session: string | undefined, timeoutSeconds: number, fresh = false) =>
    Effect.gen(function* () {
      if (!validSession(session)) {
        return yield* noSession("");
      }
      recordHook(session);
      const mine = yield* Deferred.make<void>();
      const moved: Array<Moved> = [];
      const counted = new Set<string>();
      // A first look now, and one per change after; the changes are subscribed
      // alongside the first look, so mail landing during it isn't left to the poll.
      const watch = Stream.merge(Stream.succeed(undefined), ledger.changes).pipe(
        Stream.mapEffect(() => wakeable(session, mine, moved, counted, fresh)),
        Stream.filter(settled),
        Stream.runHead,
        Effect.map(Option.getOrElse(() => timedOut))
      );
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          const previous = wakers.get(session);
          wakers.set(session, mine);
          return previous === undefined ? Effect.void : Deferred.succeed(previous, undefined);
        }),
        () =>
          Effect.raceFirst(watch, Effect.as(Deferred.await(mine), superseded)).pipe(
            Effect.timeoutOption(`${timeoutSeconds} seconds`),
            Effect.map(Option.getOrElse(() => timedOut))
          ),
        (_, exit) =>
          Effect.sync(() => {
            if (wakers.get(session) === mine) wakers.delete(session);
            for (const address of counted) changeWaits(address, -1);
            // A mark moves only with the result that names it: undo those whose result was lost.
            restoreMarks(woken, moved, Exit.isSuccess(exit) ? exit.value.addresses : []);
          })
      );
    }).pipe(Effect.withSpan("Bus.wake"));

  return Bus.of({
    withOwner,
    peers,
    localPeers,
    deliver,
    deliverWake,
    wake,
  });
};
