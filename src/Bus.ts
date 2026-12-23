import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { AddressPermits } from "@agent-bus/coordination/contract";
import { Context, Deferred, Duration, Effect, Exit, Option, Schema, Stream } from "effect";
import {
  type Activity,
  type ActivityReason,
  ActivityValue,
  type AddressCommand,
  AddressCommandJson,
  activityAt,
  ambientRoutes,
  foldStanding,
  InvalidQuery,
  isFor,
  LedgerError,
  lackingWake,
  latestPresences,
  Message,
  type MuteScope,
  NotJoined,
  NotOwner,
  needsScan,
  normalizeMutes,
  Origin,
  type PresenceConflict,
  type RecipientStanding,
  runOf,
  type Standing,
  type Subscriber,
  topicName,
  validSession,
} from "./domain.ts";
import { type CommandRead, type Ledger, NativePresenceRead, validEntryId } from "./Ledger.ts";
import {
  encodeMailboxFact,
  type MailboxState,
  type MailboxUnresolved,
  mailboxInstallationRef,
  mailboxPresenceRef,
  mailboxRunRef,
} from "./mailbox-model.ts";
import {
  hintBasis,
  incompleteMailbox,
  type MailboxAccess,
  type MailboxBasis,
  readMailboxSlice,
} from "./mailbox-read.ts";
import {
  admitEntry,
  MAX_STORED_ENTRY_BYTES,
  readableEntry,
  WAKE_LISTED_BYTES,
} from "./message-carrier.ts";
import { advancingWakeReader, encodeProof } from "./native-wake.ts";
import { canonicalJson } from "./orientation-model.ts";
import { directoryAt } from "./orientation-read.ts";
import type { Pin, QueryGateway } from "./Query.ts";
import {
  CheckWakeBindingRequest,
  MAX_WAKE_COVERAGE_IDS,
  MAX_WAKE_OBSERVATION_BYTES,
  ObserveWakeRequest,
  sameWakeBinding,
  type WakeBinding,
  WakeBindingCheck,
  WakeObservation,
  wakeObservationCarrierBytes,
} from "./wake-observation.ts";

/** Process-wide retained routing bytes and keys for native Codex wake. */
const MAX_NATIVE_WAKE_PROOF_BYTES = 512 * 1024;

export interface PublishInput {
  readonly from: string;
  /** The sending session, which must own `from`. */
  readonly session: string | undefined;
  readonly to: ReadonlyArray<string>;
  readonly body: string;
  readonly subject?: string | undefined;
  readonly replyTo?: string | undefined;
  /**
   * Audience members to wake despite inactivity or mutes, or "all" of those who would otherwise
   * be suppressed, which first returns NOT_SENT with that set and a digest to `confirm`.
   */
  readonly pierce?: ReadonlyArray<string> | "all" | undefined;
  /** The digest of a NOT_SENT pierce of all, to send exactly that set. */
  readonly confirm?: string | undefined;
  /**
   * A lowercase UUIDv7 naming this send and all its retries; it becomes the message's id. The
   * entry stored under it decides a retry: the same send returns the original, replayed.
   */
  readonly operation?: string | undefined;
}

/**
 * Direct recipients whose wake prerequisites the sender's own ownership read showed lacking, at
 * that read's commit `t`, before the send was appended. Recipients can join, leave or renew after
 * it; and its absence never means a wake routes or will arrive.
 */
export interface WakeNotice {
  /** The incarnation and commit of the read, as a query's snapshot names them. */
  readonly ledger: string;
  readonly t: number;
  /** The first of them, in `to` order, whose JSON array fits {@link WAKE_LISTED_BYTES}; possibly none. */
  readonly lacking: ReadonlyArray<{
    readonly address: string;
    readonly standing: RecipientStanding;
  }>;
  /** How many more lacked beyond those listed, when any did. */
  readonly unlisted?: number;
}

/** The longest prefix of `rows` whose JSON array fits the budget, and how many it leaves out. */
const listWithin = <A>(rows: ReadonlyArray<A>, budget: number) => {
  let used = 2; // the brackets
  let listed = 0;
  for (const row of rows) {
    used += Buffer.byteLength(JSON.stringify(row), "utf8") + (listed > 0 ? 1 : 0);
    if (used > budget) break;
    listed += 1;
  }
  return { listed: rows.slice(0, listed), unlisted: rows.length - listed };
};

/** A sent message, with the wake notice its sender's presence observation produced, if any. */
export interface Posted {
  readonly message: Message;
  readonly wake?: WakeNotice;
  /**
   * This call wrote nothing: the message was already stored under its operation. Absent, the
   * message is stored once under that id; it does not say this call was the one that wrote it.
   */
  readonly replayed?: true;
}

/** A pierce of all that was not confirmed: nothing was written. */
export interface NotSent {
  readonly status: "NOT_SENT";
  /** The audience members the message would otherwise not wake, sorted. */
  readonly bypass: ReadonlyArray<string>;
  /** Pass as `confirm`, with the same message, to send it piercing exactly `bypass`. */
  readonly digest: string;
}

/** An owner's change of its address's activity, mutes or both: one written command. */
export interface ActivityInput {
  readonly address: string;
  readonly session: string | undefined;
  /** A UUIDv7 naming this change and all its retries. */
  readonly operation: string;
  readonly activity?: "active" | "inactive" | undefined;
  /** The complete mute set, replacing the current one. */
  readonly mutes?: ReadonlyArray<MuteScope> | undefined;
}

/**
 * What became of an activity command, decided by its own commit: applied, or refused because
 * the address had no joined holder, another holder, or a later run by then. UNKNOWN may have
 * committed: retry only the identical intent with the same operation.
 */
export type ActivityResult =
  | {
      readonly status: "APPLIED";
      readonly operation: string;
      readonly cut: Pin;
      readonly activity: Activity;
      readonly activeSince?: string;
      readonly activityReason?: ActivityReason;
      readonly mutes: ReadonlyArray<MuteScope>;
    }
  | {
      readonly status: "CONFLICT";
      readonly operation: string;
      readonly cut: Pin;
      readonly reason: "not-joined" | "not-holder" | "stale-run";
    }
  | { readonly status: "UNKNOWN"; readonly operation: string }
  | { readonly status: "IDENTITY_MISMATCH"; readonly operation: string };

type PublishError = LedgerError | NotJoined | NotOwner | PresenceConflict | InvalidQuery;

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

/**
 * Whether a wake's eligible mail is news against what an earlier wake of the same join rang for,
 * and the coverage it moves to. News is eligible mail not yet rung for, or a read since: a partial
 * read rings again. Held-back mail becoming eligible rings once; suppression shrinking the
 * eligible set never rings, and mail rung for doesn't ring again when it becomes eligible again.
 * Coverage keeps only unread mail, so it stays bounded by the unread mail.
 */
export const cover = (
  covered: Coverage | undefined,
  { messages, unread, cursor }: WakePending
): { readonly news: boolean; readonly coverage: Coverage } => {
  const rung = new Set(covered?.rung);
  const news =
    covered === undefined ||
    covered.cursor !== cursor ||
    messages.some((message) => !rung.has(message.id));
  const still = new Set(unread);
  for (const message of messages) rung.add(message.id);
  return {
    news,
    coverage: { rung: [...rung].filter((id) => still.has(id)), cursor },
  };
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
    /** A pierce of "all" without its confirming digest returns NOT_SENT and writes nothing. */
    readonly publish: {
      (
        input: PublishInput & { readonly pierce?: ReadonlyArray<string> | undefined }
      ): Effect.Effect<Posted, PublishError>;
      (input: PublishInput): Effect.Effect<Posted | NotSent, PublishError>;
    };
    /**
     * Sets the owner's activity, mutes or both by writing one command, never a no-op. A
     * recorded operation returns its original receipt without writing.
     */
    readonly activity: (
      input: ActivityInput
    ) => Effect.Effect<ActivityResult, LedgerError | NotJoined | NotOwner | InvalidQuery>;
    /** Runs a publisher operation under the same ownership lock as ordinary sends. */
    readonly withOwner: <A, E>(
      address: string,
      session: string | undefined,
      action: (owner: Subscriber) => Effect.Effect<A, E>
    ) => Effect.Effect<A, E | LedgerError | NotJoined | NotOwner>;
    readonly peers: Effect.Effect<ReadonlyArray<Subscriber>, LedgerError>;
    readonly localPeers: Effect.Effect<ReadonlyArray<Subscriber>, LedgerError>;
    /** Checks captured native authority without consulting mail, cursor or wake eligibility. */
    readonly checkWakeBinding: (
      input: CheckWakeBindingRequest
    ) => Effect.Effect<WakeBindingCheck, LedgerError | NotJoined | NotOwner | InvalidQuery>;
    /** Pure ownership-checked wake evidence; the caller alone retains or commits coverage. */
    readonly observeWake: (
      input: ObserveWakeRequest
    ) => Effect.Effect<WakeObservation, LedgerError | NotJoined | NotOwner | InvalidQuery>;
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
      nudge: (pending: WakePending) => Effect.Effect<A, E>,
      options?: DeliveryOptions<E2>
    ) => Effect.Effect<A | undefined, LedgerError | NotJoined | E | E2>;
    readonly mailbox: MailboxAccess;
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

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isActivityValue = Schema.is(ActivityValue);
const decodeCommand = Schema.decodeUnknownOption(AddressCommandJson, {
  onExcessProperty: "error",
});

/** A command's retry identity: what the caller asked for, never its runtime, run or time. */
const intentOf = (command: {
  readonly address: string;
  readonly session: string | undefined;
  readonly activity?: string | undefined;
  readonly mutes?: ReadonlyArray<MuteScope> | undefined;
}) =>
  canonicalJson({
    address: command.address,
    session: command.session,
    activity: command.activity,
    mutes: command.mutes,
  });

/**
 * A send's retry identity: what the caller asked for, with the pierce set it resolved to, never
 * its id, time or origin. A NOT_SENT digest hashes exactly this.
 */
const sendIntentOf = (
  draft: Pick<Message, "from" | "to" | "subject" | "body" | "kind" | "replyTo">,
  bypass: ReadonlyArray<string>
) =>
  canonicalJson({
    from: draft.from,
    to: draft.to,
    subject: draft.subject,
    body: draft.body,
    kind: draft.kind,
    replyTo: draft.replyTo,
    bypass,
  });

const digestOf = (draft: Parameters<typeof sendIntentOf>[0], bypass: ReadonlyArray<string>) =>
  createHash("sha256").update(sendIntentOf(draft, bypass)).digest("hex");

/** A named pierce as it is stored: once each, without the direct recipients, sorted. */
const namedPierce = (pierce: ReadonlyArray<string>, to: ReadonlyArray<string>) =>
  [...new Set(pierce)].filter((address) => !to.includes(address)).sort();

/** Concern topics by directory id at one commit; undefined where the designation is unreadable. */
type Concerns = Map<
  string,
  ReadonlyArray<{ readonly id: string; readonly topic: string }> | undefined
>;

/** Capabilities borrowed from the writer while publish and wake still live here. */
type WriterOwnership = Pick<
  MailboxAccess,
  "local" | "ownedIn" | "touch" | "noSession" | "changeWaits"
> &
  Pick<Bus["Service"], "peers" | "localPeers"> & {
    readonly installation: string;
    readonly now: Effect.Effect<string>;
    readonly owned: (
      address: string,
      session: string | undefined
    ) => Effect.Effect<Subscriber, LedgerError | NotJoined | NotOwner>;
    readonly conflict: (address: string) => PresenceConflict;
    readonly unresolvedMailbox: (reason: MailboxUnresolved["reason"]) => LedgerError;
    readonly recordHook: (session: string) => void;
  };

export const makeBus =
  (ownership: WriterOwnership, hostOf = hostname, storedEntryBytes = MAX_STORED_ENTRY_BYTES) =>
  (ledger: Ledger["Service"], gateway: QueryGateway["Service"], permits: AddressPermits) => {
    const {
      installation,
      now,
      peers,
      localPeers,
      local,
      touch,
      noSession,
      ownedIn,
      owned,
      conflict,
      unresolvedMailbox,
      recordHook,
      changeWaits,
    } = ownership;
    /** An address's standing and activity at commit `t`, from the one indexed basis. */
    const standingAt = (address: string, t: number, presenceCut?: Pin) =>
      Effect.gen(function* () {
        const standing = foldStanding(address, yield* ledger.log(t, presenceCut));
        const scan = needsScan(standing)
          ? yield* ledger.direct(address, standing.anchor.t, t)
          : undefined;
        return { standing, ...activityAt(standing, scan) };
      });

    /** A directory's concerns at commit `t`, read once per pass; unreadable is undefined. */
    const concernsAt = (concerns: Concerns, directory: string, t: number) =>
      Effect.gen(function* () {
        const key = JSON.stringify([t, directory]);
        if (concerns.has(key)) return concerns.get(key);
        const resolved = yield* directoryAt(gateway, t, directory).pipe(
          Effect.map((found) => found?.value.directory.concerns ?? []),
          Effect.orElseSucceed(() => undefined)
        );
        concerns.set(key, resolved);
        return resolved;
      });

    /**
     * Whether any ambient route escapes the mutes, with directory and concern mutes resolved at
     * commit `t`. A designation that can't be read covers nothing: muting errs toward contact.
     */
    const uncovered = (
      mutes: ReadonlyArray<MuteScope>,
      routes: ReadonlyArray<string>,
      t: number,
      concerns: Concerns
    ) =>
      Effect.gen(function* () {
        for (const route of routes) {
          if (route === "*") {
            if (!mutes.some((mute) => mute.scope === "programme")) return true;
            continue;
          }
          const topic = route.slice(1);
          if (mutes.some((mute) => mute.scope === "topic" && mute.topic === topic)) continue;
          let covered = false;
          for (const mute of mutes) {
            if (mute.scope !== "directory" && mute.scope !== "concern") continue;
            const registered = yield* concernsAt(concerns, mute.directory, t);
            covered =
              registered?.some(
                (concern) =>
                  (mute.scope === "directory" || concern.id === mute.concern) &&
                  topicName(concern.topic) === topic
              ) ?? false;
            if (covered) break;
          }
          if (!covered) return true;
        }
        return false;
      });

    /**
     * Whether ambient mail would leave a peer asleep: inactive, or every route muted at `t`. A
     * standing that can't be read fails the call: no bypass set is fabricated without it.
     */
    const suppressed = (peer: Subscriber, message: Message, t: number, concerns: Concerns) =>
      Effect.gen(function* () {
        const { standing, activity } = yield* standingAt(peer.address, t);
        if (activity === "inactive") return true;
        if (standing.mutes.length === 0) return false;
        return !(yield* uncovered(standing.mutes, ambientRoutes(message, peer), t, concerns));
      });

    /**
     * The wake law (docs/frames/reachable-inactivity.md): direct mail always wakes, and
     * reactivates by being direct mail after the anchor; a pierce wakes without reactivating;
     * otherwise mail wakes an active or unknown address through an unmuted ambient route.
     * Activity is read at the slice's cut, only when some mail is ambient. Direct and pierced
     * mail needs no standing, so a standing that can't be read leaves only that mail eligible;
     * with none, the pass fails, as an unreadable entry does. Either way the ambient mail stays
     * unread until the ledger can be read again.
     */
    const eligibleOf = <M extends WakeMessage>(
      subscriber: Subscriber,
      entries: ReadonlyArray<DeliveryEntry<M>>,
      cut: Pin
    ) =>
      Effect.gen(function* () {
        const { address } = subscriber;
        const reaches = (message: WakeMessage) =>
          message.to.includes(address) || (message.pierce ?? []).includes(address);
        const all = entries.map((entry) => entry.message);
        const direct = all.filter(reaches);
        if (direct.length === all.length) return all;
        const read =
          direct.length === 0
            ? Option.some(yield* standingAt(address, cut.head, cut))
            : yield* Effect.option(standingAt(address, cut.head, cut));
        if (Option.isNone(read)) return direct;
        const { standing, activity } = read.value;
        const concerns: Concerns = new Map();
        const eligible: Array<M> = [];
        for (const { message, end } of entries) {
          if (
            reaches(message) ||
            (activity !== "inactive" &&
              (standing.mutes.length === 0 ||
                (yield* uncovered(
                  standing.mutes,
                  ambientRoutes(message, subscriber),
                  end,
                  concerns
                ))))
          ) {
            eligible.push(message);
          }
        }
        return eligible;
      });

    /**
     * Ownership and the wake notice come from one presence read under the sender's claiming
     * lock. The ledger admits the send only if the sender's presence has not changed since
     * that read, including on another machine. The wake notice still describes the earlier cut.
     */
    function publish(
      input: PublishInput & { readonly pierce?: ReadonlyArray<string> | undefined }
    ): Effect.Effect<Posted, PublishError>;
    function publish(input: PublishInput): Effect.Effect<Posted | NotSent, PublishError>;
    function publish(input: PublishInput): Effect.Effect<Posted | NotSent, PublishError> {
      return Effect.gen(function* () {
        const { operation } = input;
        if (operation !== undefined && !validEntryId(operation)) {
          return yield* new InvalidQuery({
            message:
              "operation must be a lowercase UUIDv7, the same for every retry of this send. Nothing was sent.",
          });
        }
        /**
         * Ownership, required on every attempt. A retry's refusal says nothing of an earlier
         * attempt under the operation, which may have committed; nor does it reveal one.
         */
        const owns = (presences: ReadonlyMap<string, Subscriber>) =>
          ownedIn(presences, input.from, input.session).pipe(
            Effect.mapError((error) => {
              if (operation === undefined || !validSession(input.session)) return error;
              const fields = {
                address: input.from,
                message: `${input.from} is not held by this session, so the bus cannot answer for operation ${operation}: an earlier attempt under it may have committed. Read whether it did from history before sending this message again.`,
              };
              return error._tag === "NotJoined" ? new NotJoined(fields) : new NotOwner(fields);
            })
          );
        const read = yield* ledger.presenceAt();
        const all = latestPresences(read.entries);
        const sender = yield* owns(all);
        yield* touch(input.from);
        const lacking = lackingWake(all, input.from, input.to);
        const { listed, unlisted } = listWithin(lacking, WAKE_LISTED_BYTES);
        const wake: WakeNotice | undefined =
          lacking.length === 0
            ? undefined
            : {
                ledger: read.cut.incarnation,
                t: read.cut.head,
                lacking: listed,
                ...(unlisted > 0 ? { unlisted } : {}),
              };
        const posted = (message: Message, replayed: boolean): Posted => ({
          message,
          ...(wake === undefined ? {} : { wake }),
          ...(replayed ? { replayed: true as const } : {}),
        });
        const draft = new Message({
          id: operation ?? Bun.randomUUIDv7(),
          ts: yield* now,
          from: input.from,
          to: [...input.to],
          kind: "message",
          body: input.body,
          ...optional("subject", input.subject),
          ...optional("replyTo", input.replyTo),
          origin: yield* originFor(sender.cwd, hostOf),
        });
        const mismatch = (id: string) =>
          new InvalidQuery({
            code: "IDENTITY_MISMATCH",
            message: `operation ${id} already names another entry than this send: another sender, audience, subject, body, replyTo or pierce. Nothing was written; use a new operation for a new message.`,
          });
        const unconfirmed = (id: string) =>
          new LedgerError({
            message: `The bus could not confirm whether this message was sent: it may have committed as ${id}. Retry the identical call with operation ${id}: it returns the message if it was stored and sends it once if not.`,
          });
        /**
         * Whether a stored entry is this send: the same sender, `to` exactly as given (order and
         * duplicates included, as the digest hashes it), subject, body, replyTo and pierce set.
         * A named pierce compares as it is stored. A pierce of all is the stored set this call's
         * `confirm` names, so a retry is decided by what was sent, not by the set now; without
         * `confirm` it is not the confirmed send.
         */
        const isThisSend = (stored: Message) => {
          if (stored.kind !== "message" || stored.from !== input.from) return false;
          const bypass = stored.pierce ?? [];
          const intent = sendIntentOf(stored, bypass);
          if (input.pierce === "all") {
            return (
              sendIntentOf(draft, bypass) === intent && input.confirm === digestOf(stored, bypass)
            );
          }
          const named = input.pierce === undefined ? [] : namedPierce(input.pierce, draft.to);
          return sendIntentOf(draft, named) === intent;
        };
        const store = Effect.fn("Bus.publish.store")(function* (message: Message) {
          // Only a new send reaches here. Its entry as stored, pierce set included, must fit
          // the point read that settles its retries, with or without an operation: one sent
          // without is retried under the id an unconfirmed error names.
          yield* readableEntry(message, storedEntryBytes);
          const admission = yield* ledger.admit(message, read.cut);
          if (admission.status === "REFUSED") {
            // The write is definitively refused even if the reason cannot be read back.
            const state = yield* Effect.option(ledger.presenceAt(admission.cut.head));
            if (Option.isSome(state)) {
              yield* owns(latestPresences(state.value.entries));
            }
          }
          if (operation === undefined) {
            if (admission.status === "UNKNOWN") return yield* unconfirmed(message.id);
            if (admission.status === "REFUSED") return yield* conflict(input.from);
            return posted(message, false);
          }
          // The entry stored under the operation decides every outcome: an earlier or racing
          // attempt's entry refuses this insert, or answers it as a no-op at its own commit.
          const settled = yield* ledger.readEntry(message.id);
          if (settled.status === "FOUND") {
            if (!isThisSend(settled.message)) return yield* mismatch(message.id);
            // `replayed` is reported only where it is certain this call wrote nothing: the insert
            // was refused, or the stored entry carries another attempt's time or origin. Its
            // absence never says which attempt wrote the entry: an admission or an unknown
            // outcome can be another attempt's identical entry, read at its commit, and two
            // attempts with one time and origin can't be told apart.
            const wroteNothing =
              admission.status === "REFUSED" ||
              settled.message.ts !== message.ts ||
              canonicalJson(settled.message.origin) !== canonicalJson(message.origin);
            return posted(settled.message, wroteNothing);
          }
          if (settled.status === "ABSENT" && admission.status === "REFUSED") {
            return yield* conflict(input.from);
          }
          return yield* unconfirmed(message.id);
        });
        // A send already stored under the operation is returned before anything outside its
        // intent is checked: its carrier was admitted when it was stored, and this attempt's
        // origin, which the carrier counts and the intent ignores, may since have grown. Nor is
        // its pierce set resolved again, and nothing is written.
        if (operation !== undefined) {
          const recorded = yield* ledger.readEntry(operation);
          if (recorded.status === "FOUND") {
            if (!isThisSend(recorded.message)) return yield* mismatch(operation);
            return posted(recorded.message, true);
          }
          if (recorded.status !== "ABSENT") {
            return yield* new LedgerError({
              message: `The entry under operation ${operation} could not be read, so nothing was sent. Retry the identical call with the same operation.`,
            });
          }
        }
        // Only a new send is admitted. The optional pierce set changes routing, not the public
        // read carrier.
        yield* admitEntry(draft);
        if (input.pierce === undefined) return yield* store(draft);
        const audience = (yield* peers).filter((peer) => isFor(draft, peer));
        let pierce: Array<string>;
        if (input.pierce === "all") {
          const head = yield* ledger.end;
          const concerns: Concerns = new Map();
          pierce = [];
          for (const peer of audience) {
            if (draft.to.includes(peer.address)) continue;
            if (yield* suppressed(peer, draft, head, concerns)) pierce.push(peer.address);
          }
          pierce.sort();
          const digest = digestOf(draft, pierce);
          if (input.confirm !== digest) {
            return { status: "NOT_SENT", bypass: pierce, digest } satisfies NotSent;
          }
        } else {
          const outside = input.pierce.find(
            (address) => !audience.some((peer) => peer.address === address)
          );
          if (outside !== undefined) {
            return yield* new InvalidQuery({
              message: `${outside} is not in this message's audience: pierce names only joined peers it already reaches. Nothing was sent.`,
            });
          }
          pierce = namedPierce(input.pierce, draft.to);
        }
        return yield* store(pierce.length === 0 ? draft : new Message({ ...draft, pierce }));
      }).pipe(permits.claiming(input.from), Effect.withSpan("Bus.publish"));
    }

    /** The receipt a recorded command earns at its own commit; any failure to read it is UNKNOWN. */
    const receiptOf = (
      found: Extract<CommandRead, { readonly status: "FOUND" }>,
      address: string,
      operation: string,
      intent: string
    ) =>
      Effect.gen(function* () {
        const unknown: ActivityResult = { status: "UNKNOWN", operation };
        const stored = decodeCommand(found.json);
        if (Option.isNone(stored)) return unknown;
        if (intentOf(stored.value) !== intent) {
          return { status: "IDENTITY_MISMATCH", operation } satisfies ActivityResult;
        }
        const standing: Standing = foldStanding(address, yield* ledger.log(found.t));
        const verdict = standing.verdicts.get(operation);
        const cut = { head: found.t, incarnation: found.cut.incarnation };
        if (verdict === undefined) return unknown;
        if (verdict.status === "CONFLICT") {
          return {
            status: "CONFLICT",
            operation,
            cut,
            reason: verdict.reason,
          } satisfies ActivityResult;
        }
        const scan = needsScan(standing)
          ? yield* ledger.direct(address, standing.anchor.t, found.t)
          : undefined;
        return {
          status: "APPLIED",
          operation,
          cut,
          ...activityAt(standing, scan),
          mutes: [...standing.mutes],
        } satisfies ActivityResult;
      }).pipe(Effect.orElseSucceed((): ActivityResult => ({ status: "UNKNOWN", operation })));

    const activity = (input: ActivityInput) =>
      Effect.gen(function* () {
        const refuse = (problem: string) =>
          new InvalidQuery({ message: `${problem} Nothing was written.` });
        if (typeof input.operation !== "string" || !UUID_V7.test(input.operation)) {
          return yield* refuse("operation must be a UUIDv7, the same for every retry.");
        }
        const operation = input.operation.toLowerCase();
        if (input.activity === undefined && input.mutes === undefined) {
          return yield* refuse("Give activity, mutes or both.");
        }
        if (input.activity !== undefined && !isActivityValue(input.activity)) {
          return yield* refuse('activity must be "active" or "inactive".');
        }
        const mutes = input.mutes === undefined ? undefined : normalizeMutes(input.mutes);
        if (input.mutes !== undefined && mutes === undefined) {
          return yield* refuse(
            "Each mute is {scope: programme}, {scope: topic, topic}, {scope: directory, directory} or {scope: concern, directory, concern}, with no other fields."
          );
        }
        // A call that can never own the address is refused before anything is read.
        if (!validSession(input.session)) return yield* noSession(input.address);
        const intent = intentOf({ ...input, mutes });
        const unknown: ActivityResult = { status: "UNKNOWN", operation };

        const recorded = yield* ledger.readCommand(operation);
        if (recorded.status === "FOUND") {
          return yield* receiptOf(recorded, input.address, operation, intent);
        }
        if (recorded.status !== "ABSENT") return unknown;
        // Ownership at the cut where the operation was absent: a refusal here wrote nothing, and
        // says nothing of any other attempt with the same operation. A log that can't be read
        // fails the call before anything is written.
        const at = recorded.cut.head;
        const { holder } = foldStanding(input.address, yield* ledger.log(at));
        if (holder === undefined || holder.presence.status !== "joined") {
          return yield* new NotJoined({
            address: input.address,
            message: `${input.address} has not joined the bus; this call wrote nothing (operation ${operation} was absent at t=${at}).`,
          });
        }
        if (holder.presence.session !== input.session) {
          return yield* new NotOwner({
            address: input.address,
            message: `${input.address} belongs to another session; this call wrote nothing (operation ${operation} was absent at t=${at}).`,
          });
        }
        yield* touch(input.address);
        const command: AddressCommand = {
          address: input.address,
          runtime: holder.presence.runtime,
          session: input.session,
          run: runOf(holder),
          ts: yield* now,
          ...optional("activity", input.activity),
          ...optional("mutes", mutes),
        };
        // A lost response may still have committed: only reading the node back decides.
        yield* Effect.ignore(ledger.appendCommand(operation, JSON.stringify(command)));
        const written = yield* ledger.readCommand(operation);
        return written.status === "FOUND"
          ? yield* receiptOf(written, input.address, operation, intent)
          : unknown;
      }).pipe(permits.claiming(input.address), Effect.withSpan("Bus.activity"));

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

    const unprovedSource = () =>
      new LedgerError({
        message:
          "The original mailbox import does not establish this holding's read source. Nothing was served or changed. Ask the operator to reconcile the retained evidence; do not rejoin or replay.",
      });

    /** Only an intact initial import can identify the source, including a confirmed nonlocal one. */
    const legacyReadOnSource = (
      subscriber: Subscriber,
      cut: Pin,
      state: Extract<MailboxState, { status: "FOUND" }>
    ) =>
      Effect.gen(function* () {
        if (
          subscriber.presence.installation !== undefined ||
          subscriber.presence.status !== "joined"
        )
          return false;
        let first = state.current;
        if (first.t !== state.initialT) {
          const original = yield* ledger.mailboxAt(subscriber.address, {
            ...cut,
            head: state.initialT,
          });
          if (original.status !== "FOUND" || original.current.t !== state.initialT)
            return yield* unprovedSource();
          const intact = yield* ledger.mailboxReceiptAt(
            subscriber.address,
            original.current.record.operation,
            cut
          );
          if (intact.status === "UNAVAILABLE")
            return yield* new LedgerError({
              message:
                "The original mailbox import receipt could not be read. This call served and changed nothing. Retry the same call once when the store is available, keeping the same readId or acknowledgement receipt. Do not rejoin.",
            });
          if (
            intact.status !== "FOUND" ||
            intact.t !== state.initialT ||
            encodeMailboxFact(intact.record) !== encodeMailboxFact(original.current.record)
          )
            return yield* unprovedSource();
          first = intact;
        }
        const { record } = first;
        // An ordinary start is not a missing import; it never carried a manual-read grant.
        if (record.kind === "start" && record.origin !== "import") return false;
        if (
          record.kind !== "start" ||
          record.previous !== null ||
          record.legacySource?.cut.incarnation !== cut.incarnation ||
          record.legacySource.presenceRef !== mailboxPresenceRef(subscriber.joinId) ||
          record.runRef !== mailboxRunRef(runOf(subscriber)) ||
          (state.current.t !== state.initialT &&
            (state.current.record.kind !== "ack" ||
              state.current.record.runRef !== record.runRef ||
              state.current.record.subscription.presenceRef !== record.legacySource.presenceRef))
        )
          return yield* unprovedSource();
        return record.legacySource.installationRef === mailboxInstallationRef(installation);
      });

    const mailboxBasis = (subscriber: Subscriber, cut: Pin, manual = false) =>
      Effect.gen(function* () {
        const address = subscriber.address;
        const notLocal = () =>
          new NotJoined({
            address,
            message: "This holding did not join from this installation; nothing was changed.",
          });
        if (!local(subscriber) && (!manual || subscriber.presence.installation !== undefined))
          return yield* notLocal();
        const state = yield* ledger.mailboxAt(address, cut);
        if (state.status === "UNRESOLVED") return yield* unresolvedMailbox(state.reason);
        if (state.status !== "FOUND") {
          if (!local(subscriber)) return yield* unprovedSource();
          return yield* new NotJoined({
            address,
            message: "This holding has no ledger position; nothing was changed.",
          });
        }
        if (!local(subscriber) && !(yield* legacyReadOnSource(subscriber, cut, state)))
          return yield* notLocal();
        return {
          subscriber,
          cut,
          position: state.position,
          positionOperation: state.current.record.operation,
        } satisfies MailboxBasis;
      });

    const hints = new Map<
      string,
      {
        readonly basis: string;
        readonly through: number;
        readonly nativeCommit: string | undefined;
      }
    >();
    const nativeCommitMatches = (cut: Pin, expected: string) =>
      ledger.sourceCommitAt(cut).pipe(
        Effect.map((found) => found === expected),
        Effect.orElseSucceed(() => false)
      );

    const pendingStart = (basis: MailboxBasis) =>
      Effect.gen(function* () {
        const { subscriber, cut, position } = basis;
        const hint = hints.get(subscriber.address);
        if (hint === undefined) return position;
        // An empty hint has no proof about edits to older candidates. The guarded
        // provider can use it for ordinary reads only at its original native cut.
        if (ledger.mailboxRouteSubjectsAt !== undefined && hint.through !== cut.head)
          return position;
        if (
          hint.basis === hintBasis(basis) &&
          hint.through >= position &&
          hint.through <= cut.head
        ) {
          const nativeCommit = ledger.nativeCommitFor?.(cut);
          if (nativeCommit === undefined) {
            if (ledger.nativeCommitFor === undefined) return hint.through;
          } else if (hint.nativeCommit !== undefined) {
            const same =
              hint.through === cut.head
                ? hint.nativeCommit === nativeCommit
                : yield* nativeCommitMatches(
                    { head: hint.through, incarnation: cut.incarnation },
                    hint.nativeCommit
                  );
            if (same) return hint.through;
          }
        }
        hints.delete(subscriber.address);
        return position;
      });

    const confirmNativeCut = (cut: Pin) =>
      Effect.gen(function* () {
        const native = ledger.nativeCommitFor?.(cut);
        if (native !== undefined && !(yield* nativeCommitMatches(cut, native))) {
          return yield* new LedgerError({
            message: "The native commit changed or could not be confirmed. Nothing was delivered.",
          });
        }
      });

    /** Shared pinned proof; only a successful empty pass may choose to retain its progress. */
    const pending = (basis: MailboxBasis, start?: number) =>
      Effect.gen(function* () {
        const { subscriber, cut } = basis;
        const from = start ?? (yield* pendingStart(basis));
        const result = yield* readMailboxSlice(ledger, from, cut, subscriber);
        if (from > basis.position) yield* confirmNativeCut(cut);
        return result;
      }).pipe(Effect.withSpan("Bus.pending"));

    const rememberEmpty = (basis: MailboxBasis) =>
      Effect.gen(function* () {
        const {
          cut,
          position,
          subscriber: { address },
        } = basis;
        if (cut.head <= position) return;
        const nativeCommit = ledger.nativeCommitFor?.(cut);
        if (ledger.nativeCommitFor !== undefined && nativeCommit === undefined) return;
        const identity = hintBasis(basis);
        const previous = hints.get(address);
        if (
          previous?.basis === identity &&
          previous.through === cut.head &&
          previous.nativeCommit === nativeCommit
        )
          return;
        if (nativeCommit !== undefined && !(yield* nativeCommitMatches(cut, nativeCommit))) return;
        hints.set(address, { basis: identity, through: cut.head, nativeCommit });
      });

    const wholeRead = (basis: MailboxBasis, start?: number) =>
      pending(basis, start).pipe(
        Effect.flatMap(({ entries, damage }) =>
          damage === undefined ? Effect.succeed(entries) : Effect.fail(incompleteMailbox(damage))
        )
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
        if (
          native !== undefined &&
          routing.length > 0 &&
          proofBytes < MAX_NATIVE_WAKE_PROOF_BYTES
        ) {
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

    const wakeHolding = (address: string, session: string | undefined, at?: number) =>
      Effect.gen(function* () {
        const read = yield* ledger.presenceAt(at);
        const subscriber = yield* ownedIn(latestPresences(read.entries), address, session);
        if (!local(subscriber)) {
          return yield* new InvalidQuery({
            message: "This holding did not join from this installation; nothing was changed.",
          });
        }
        const binding: WakeBinding = {
          address,
          session: subscriber.presence.session ?? "",
          runtime: subscriber.presence.runtime,
          installation: subscriber.presence.installation ?? "",
          incarnation: read.cut.incarnation,
          run: runOf(subscriber),
        };
        return { subscriber, binding, cut: read.cut };
      });

    const currentWakeHolding = (
      address: string,
      session: string | undefined,
      previous: { readonly subscriber: Subscriber; readonly cut: Pin }
    ) =>
      Effect.gen(function* () {
        const current = yield* wakeHolding(address, session);
        if (
          current.cut.incarnation !== previous.cut.incarnation ||
          current.subscriber.joinId !== previous.subscriber.joinId
        ) {
          return yield* new InvalidQuery({
            message:
              "The holding or ledger changed during observation; retry without advancing coverage.",
          });
        }
        return current;
      });

    const checkWakeBinding = Effect.fn("Bus.checkWakeBinding")(function* (
      input: CheckWakeBindingRequest
    ) {
      const checked = yield* Schema.decodeUnknownEffect(CheckWakeBindingRequest, {
        onExcessProperty: "error",
      })(input).pipe(
        Effect.mapError(
          () =>
            new InvalidQuery({
              message: "Invalid wake binding check arguments; nothing was changed.",
            })
        )
      );
      if (Buffer.byteLength(JSON.stringify(checked), "utf8") > MAX_WAKE_OBSERVATION_BYTES) {
        return yield* new InvalidQuery({
          message:
            "Wake binding check arguments exceed the complete input budget; nothing was changed.",
        });
      }
      if (!validSession(checked.session)) return yield* noSession(checked.address);
      return yield* Effect.gen(function* () {
        const first = yield* wakeHolding(checked.address, checked.session);
        if (!sameWakeBinding(checked.expectedBinding, first.binding)) {
          return yield* new InvalidQuery({
            message:
              "The wake binding is stale; obtain fresh authority for the current holding. Nothing was changed.",
          });
        }
        const current = yield* currentWakeHolding(checked.address, checked.session, first);
        const result = { binding: current.binding, observationCut: current.cut };
        if (wakeObservationCarrierBytes(result) > MAX_WAKE_OBSERVATION_BYTES) {
          return yield* new InvalidQuery({
            message:
              "The complete wake binding result exceeds this observer's capacity; nothing was changed.",
          });
        }
        return yield* Schema.decodeUnknownEffect(WakeBindingCheck)(result).pipe(
          Effect.mapError(
            () =>
              new LedgerError({
                message: "The complete wake binding evidence could not be validated.",
              })
          )
        );
      }).pipe(permits.exclusive(checked.address));
    });

    const observeOnce = (input: ObserveWakeRequest, bind?: (binding: WakeBinding) => void) =>
      Effect.gen(function* () {
        const { address, session, expectedBinding, previousCoverage } = input;
        const refuse = (message: string) => new InvalidQuery({ message });
        const first = yield* wakeHolding(address, session);
        const { subscriber, binding, cut } = first;
        for (const expected of [expectedBinding, previousCoverage?.binding]) {
          if (expected !== undefined && !sameWakeBinding(expected, binding)) {
            return yield* refuse(
              "The wake binding is stale; obtain fresh authority for the current holding. Nothing was changed."
            );
          }
        }
        // Retain this wait's first authorized holding even if its initial slice times out.
        bind?.(binding);
        const basis = yield* mailboxBasis(subscriber, cut);
        const cursor = basis.position;
        if (previousCoverage !== undefined && previousCoverage.cursor > cursor) {
          return yield* refuse(
            "Wake coverage is ahead of this holding's read position; nothing was changed."
          );
        }
        const entries = yield* wholeRead(basis);
        const messages = yield* eligibleOf(subscriber, entries, cut);
        const ready = messages.length > 0;
        let latestEligibleAt: { readonly millis: number; readonly tail: string } | undefined;
        for (const message of messages) {
          // Native messages are ISO timestamps. Refuse damaged primary evidence instead
          // of manufacturing an occurrence time from the observer's clock.
          const parts =
            /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d+))?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
              message.ts
            );
          const year = Number(parts?.[1]);
          const month = Number(parts?.[2]);
          const day = Number(parts?.[3]);
          const calendar = new Date(0);
          calendar.setUTCFullYear(year, month - 1, day);
          const timestamp = parts === null ? Number.NaN : Date.parse(message.ts);
          if (
            !Number.isFinite(timestamp) ||
            calendar.getUTCFullYear() !== year ||
            calendar.getUTCMonth() !== month - 1 ||
            calendar.getUTCDate() !== day
          ) {
            return yield* new LedgerError({ message: "An eligible message timestamp is invalid." });
          }
          const tail = (parts?.[4] ?? "").slice(3).replace(/0+$/, "");
          const tailLength = Math.max(tail.length, latestEligibleAt?.tail.length ?? 0);
          if (
            latestEligibleAt === undefined ||
            timestamp > latestEligibleAt.millis ||
            (timestamp === latestEligibleAt.millis &&
              tail.padEnd(tailLength, "0") > latestEligibleAt.tail.padEnd(tailLength, "0"))
          )
            latestEligibleAt = { millis: timestamp, tail };
        }
        const covered = cover(previousCoverage, {
          subscriber,
          cursor,
          unread: entries.map((entry) => entry.message.id),
          messages,
        });
        const nextCoverage = ready ? { binding, ...covered.coverage } : previousCoverage;
        const result: WakeObservation = {
          binding,
          observationCut: cut,
          ready,
          news: ready && covered.news,
          ...(latestEligibleAt === undefined
            ? {}
            : {
                latestEligibleAt: new Date(latestEligibleAt.millis)
                  .toISOString()
                  .replace(/Z$/, `${latestEligibleAt.tail}Z`),
              }),
          ...(nextCoverage === undefined ? {} : { nextCoverage }),
        };
        if (
          (nextCoverage?.rung.length ?? 0) > MAX_WAKE_COVERAGE_IDS ||
          wakeObservationCarrierBytes(result) > (input.maxResultBytes ?? MAX_WAKE_OBSERVATION_BYTES)
        ) {
          return yield* refuse(
            "Complete wake coverage exceeds this observer's capacity; no partial evidence was returned and nothing was changed. Read mail or reduce backlog before retrying."
          );
        }
        // A remote writer does not share our lock. Fence changes observed before return admission.
        yield* currentWakeHolding(address, session, first);
        const observation = yield* Schema.decodeUnknownEffect(WakeObservation)(result).pipe(
          Effect.mapError(
            () => new LedgerError({ message: "The complete wake evidence could not be validated." })
          )
        );
        if (entries.length === 0) yield* rememberEmpty(basis);
        return observation;
      }).pipe(permits.exclusive(input.address), Effect.withSpan("Bus.observeWake.snapshot"));

    const observeWake = Effect.fn("Bus.observeWake")(function* (input: ObserveWakeRequest) {
      const checked = yield* Schema.decodeUnknownEffect(ObserveWakeRequest, {
        onExcessProperty: "error",
      })(input).pipe(
        Effect.mapError(
          () =>
            new InvalidQuery({
              message: "Invalid wake observation arguments; nothing was changed.",
            })
        )
      );
      if (Buffer.byteLength(JSON.stringify(checked), "utf8") > MAX_WAKE_OBSERVATION_BYTES) {
        return yield* new InvalidQuery({
          message:
            "Wake observation arguments exceed the complete input budget; nothing was changed.",
        });
      }
      if (!validSession(checked.session)) return yield* noSession(checked.address);
      if (
        checked.previousCoverage !== undefined &&
        new Set(checked.previousCoverage.rung).size !== checked.previousCoverage.rung.length
      ) {
        return yield* new InvalidQuery({
          message: "Wake coverage ids must be unique; nothing was changed.",
        });
      }
      const timeoutSeconds = checked.timeoutSeconds ?? 0;
      if (timeoutSeconds === 0) return yield* observeOnce(checked);
      let binding = checked.expectedBinding;
      // Subscribe alongside the first look. Each wait keeps its initial run, never rebinds.
      const watch = Stream.merge(Stream.succeed(undefined), ledger.changes).pipe(
        Stream.mapEffect(() =>
          observeOnce(
            { ...checked, ...(binding === undefined ? {} : { expectedBinding: binding }) },
            (found) => {
              binding = found;
            }
          )
        ),
        Stream.filter((found) => found.ready && found.news),
        Stream.runHead
      );
      const found = Option.flatten(yield* Effect.timeoutOption(watch, `${timeoutSeconds} seconds`));
      return Option.isSome(found)
        ? found.value
        : yield* observeOnce({
            ...checked,
            ...(binding === undefined ? {} : { expectedBinding: binding }),
          });
    });

    const deliverWith =
      <M extends WakeMessage>(
        read: (basis: MailboxBasis) => Effect.Effect<ReadonlyArray<DeliveryEntry<M>>, LedgerError>,
        confirm: (cut: Pin) => Effect.Effect<void, LedgerError> = () => Effect.void,
        shareEmpty = true
      ) =>
      <A, E, E2 = never>(
        address: string,
        nudge: (pending: Pending<M>) => Effect.Effect<A, E>,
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
              return yield* nudge({
                subscriber,
                messages: eligible,
                unread: entries.map((entry) => entry.message.id),
                cursor: basis.position,
              });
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
            (found) => {
              const { subscriber } = found;
              // The mark as it was under the lock: if it has moved by the commit (another
              // owner's wake, after a takeover), this reading is stale and is dropped.
              const previous = woken.get(subscriber.address);
              const { news, coverage } = cover(
                previous?.joinId === subscriber.joinId ? previous.coverage : undefined,
                found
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
      publish,
      activity,
      withOwner,
      peers,
      localPeers,
      checkWakeBinding,
      mailbox: {
        ledger,
        permits,
        ownedIn,
        local,
        noSession,
        mailboxBasis: (subscriber, cut) => mailboxBasis(subscriber, cut, true),
        pending,
        rememberEmpty,
        touch,
        forgetHint: (address) => {
          hints.delete(address);
        },
        changeWaits,
      },
      observeWake,
      deliver,
      deliverWake,
      wake,
    });
  };
