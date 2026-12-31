import {
  type CodexConnections,
  type CodexError,
  CodexRouteCurrent,
  type DesktopQueue,
  noAnswerWithin,
  notListening,
  type Queued,
  timedOut,
  timeLimit,
} from "@agent-bus/native/contract";
import { sameWakeBinding, type WakeBinding } from "@agent-bus/protocol/wake";
import { type Ledger, POLL_INTERVAL } from "@agent-bus/store/contract";
import { Clock, Duration, Effect } from "effect";
import type { Ownership } from "../../../../model/policy";
import { validEntryId } from "../../../../model/policy/entry-identity.ts";
import { NativePresenceRead } from "../../../../model/policy/native-activity.ts";
import { runOf, type Subscriber } from "../../../../model/policy/subscriptions";
import type { Coverage, CoverageSince, NativeDelivery, WakePending } from "./delivery";
import { inputDigest, validToken, wakeMarks } from "./inventory";
import type { Enrollment, openSender } from "./sender";
import {
  FIRST_RETRY,
  LAST_RETRY,
  NUDGE_TIMEOUT,
  RECIPIENT_HINT_TIMEOUT,
  RECONCILE,
  RESIDENT_RECHECK,
  UNREAD_WARNING_AGE,
} from "./timing.ts";

/** Keep this first sentence stable: an older nudge may still be waiting across a deploy. */
export const nudgeHead = (address: string) =>
  `[agent-bus] New messages for ${JSON.stringify(address)}.`;

/**
 * The turn input that tells a Codex thread it has mail. It carries no text
 * from other sessions (bodies, subjects or sender addresses): a queued item
 * runs as the owner's own input, so their text stays in `bus_read`'s result.
 * The read tool, not each queued turn, describes retry and recovery.
 */
export const formatNudge = (address: string) =>
  `${nudgeHead(address)} Use bus_read unless your task requires keeping mail unread. session=$CODEX_THREAD_ID (shell). Empty or not yours: end this turn quietly.`;

/**
 * Only this installation's Codex peers with a thread to wake.
 */
const hasCodexThread = (peer: Subscriber) =>
  peer.presence.runtime === "codex" && peer.presence.codexThreadId !== undefined;

const reconcileDelay = (reconciles: number) =>
  RECONCILE[Math.min(reconciles, RECONCILE.length - 1)] ?? Duration.minutes(60);

/** Unread mail an attempt covered, and when. */
interface Covered {
  /** The eligible mail it covered, while unread, and the read position then. */
  readonly coverage: Coverage;
  readonly at: number;
  /** The attempts since the first, on the reconcile schedule. */
  readonly reconciles: number;
}

/** A nudge of ours as Codex queued it: the only item the deliverer ever removes. */
interface Posted {
  readonly id: string;
  readonly clientUserMessageId: string;
  readonly text: string;
}

const postedOf = ({ id, clientUserMessageId, text, plainText }: Queued): Posted | undefined =>
  !plainText || id === undefined || clientUserMessageId === undefined
    ? undefined
    : { id, clientUserMessageId, text };

const matchesPost = (item: Queued, posted: Posted) =>
  item.plainText &&
  item.id === posted.id &&
  item.clientUserMessageId === posted.clientUserMessageId &&
  item.text === posted.text;

// The native add checks the echo of its generated client ID. Only this reply
// can identify a fresh input. A matching listing or cleanup receipt cannot.
function addReferenceSuffix(
  threadId: string,
  expected: string,
  { id, clientUserMessageId, plainText, text }: Queued,
  previous: Posted | undefined,
  listed: readonly Queued[]
) {
  if (
    plainText !== true ||
    text !== expected ||
    !validToken(id) ||
    !clientUserMessageId ||
    !validEntryId(clientUserMessageId) ||
    id === clientUserMessageId
  )
    return "";
  const overlaps = (item: Posted | Queued) =>
    item.id === id ||
    item.id === clientUserMessageId ||
    item.clientUserMessageId === id ||
    item.clientUserMessageId === clientUserMessageId;
  if ((previous && overlaps(previous)) || listed.some(overlaps)) return "";
  const ref = inputDigest(
    JSON.stringify(["agent-bus.codex.add.v1", threadId, clientUserMessageId, text])
  );
  return ` nudgeRef=${ref}`;
}

/** What the deliverer has learned about a peer's thread. */
interface Hold {
  /** Queue evidence is local to this provider lifetime. */
  readonly home: CodexConnections["admission"] | CodexConnections["daemon"];
  /** An ordinary rejoin keeps this binding. A replay, leave or takeover starts a new run. */
  readonly binding: WakeBinding;
  /** Refusal and back-off apply to the individual join. */
  readonly joinId: string;
  /** The thread takes no direct input (a subagent): never nudge this join. */
  readonly refused: boolean;
  /** Consecutive failures, and when to try again. */
  readonly failures: number;
  readonly until: number;
  /** A missing enrolled daemon delays the next borrow, even across a read and fresh post. */
  readonly listener?: { readonly failures: number; readonly until: number } | undefined;
  /**
   * The unread mail the last attempt covered: a bus nudge waits in the
   * thread's queue, and the daemon has loaded the thread, or another process
   * holds it, or the thread can't be borrowed. That mail is attempted again
   * only on the reconcile schedule, until the owner reads or newer mail arrives.
   */
  readonly covered?: Covered | undefined;
  /** A confirmed or unanswered post. Absence alone does not warrant an early repost. */
  readonly queued?:
    | (Covered & {
        readonly recheckAt: number | undefined;
        readonly deferred: boolean;
        /** This visit confirmed our exact item, independently of any older cleanup receipt. */
        readonly ours: boolean;
      })
    | undefined;
  /** One eligible message witnessed at this read position; new tail mail only resets the wake schedule. */
  readonly backlog?:
    | {
        readonly cursor: number;
        readonly id: string;
        readonly since: bigint;
        readonly warned: boolean;
      }
    | undefined;
  /** Last deferral or incompatibility reported for this thread. Log again on a different reason. */
  readonly warned?: string | undefined;
  /**
   * The nudge this deliverer last added, as Codex answered the add, kept apart
   * from `covered`: an add that landed is known even if the borrow afterwards
   * failed. Once the mail is read, it is removed if it still waits unchanged.
   * One found waiting isn't recorded, since the owner can queue our text too.
   */
  readonly posted?: Posted | undefined;
}

/** What the deliverer knows about each peer, by address. */
export type Holds = Map<string, Hold>;

const managerDeferred = (error: CodexError) =>
  error.method === "compare-owner" || error.method === "status";

const noDirectInput = (error: CodexError) =>
  error.message.includes("direct app-server input is not allowed");

/** One period of authority for a thread. Reapproving the same provider needs a new object. */
export type CodexHome =
  | { readonly kind: "default"; readonly native: CodexConnections }
  | { readonly kind: "desktop"; readonly native: DesktopQueue }
  | {
      readonly kind: "managed";
      readonly owner: Enrollment;
      readonly sender: Pick<Effect.Success<ReturnType<typeof openSender>>, "wake">;
    };
export type CodexAssignment = {
  readonly binding: WakeBinding;
  readonly joinId: string;
  readonly home: CodexHome;
};
/** The owner supplies one complete view or undefined. Session decisions outlive address
 * grants. Keep a revoked managed session held until its owner explicitly releases it. */
export type CodexInventory = {
  readonly homes: ReadonlyMap<string, CodexHome | "held">;
  readonly assignments: readonly CodexAssignment[];
  /** Only a complete fixed-home snapshot can leave unrelated peers on the ordinary route. */
  readonly ordinary?: {
    readonly home: Extract<CodexHome, { kind: "default" }>;
    readonly reservedAddresses: ReadonlySet<string>;
  };
};
export type CodexDestinations =
  | ((subscriber: Subscriber) => CodexConnections)
  | { readonly inventory: () => CodexInventory | undefined };

// The native UUID parser can resolve alternate spellings to the same original.
// Only a literal match can grant a desktop route.
const originalId = (id: string) =>
  id
    .trim()
    .toLowerCase()
    .replace(/^urn:uuid:/, "")
    .replace(/^\{(.*)\}$/, "$1")
    .replace(
      /^([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/,
      "$1-$2-$3-$4-$5"
    );

const assignedTo = (
  inventory: CodexInventory | undefined,
  subscriber: Subscriber,
  binding: WakeBinding
) => {
  if (!inventory) return;
  const { homes, assignments } = inventory;
  const matches = assignments.filter((a) => a.binding.address === subscriber.address);
  // A mismatch on either identity must not turn into an ordinary delivery.
  if (matches.length === 0 && inventory.ordinary) {
    const thread = subscriber.presence.codexThreadId;
    if (
      !thread ||
      !binding.session ||
      inventory.ordinary.reservedAddresses.has(subscriber.address) ||
      homes.has(originalId(binding.session)) ||
      homes.has(originalId(thread))
    )
      return;
    return inventory.ordinary;
  }
  const target = matches[0];
  if (
    !target ||
    matches.length !== 1 ||
    target.joinId !== subscriber.joinId ||
    !binding.session ||
    binding.session !== subscriber.presence.codexThreadId ||
    homes.get(binding.session) !== target.home ||
    !sameWakeBinding(binding, target.binding)
  )
    return;
  // A second address must not silently lend the default daemon a managed thread.
  if (
    target.home.kind === "default" &&
    assignments.some((a) => a.home.kind !== "default" && a.binding.session === binding.session)
  )
    return;
  return target;
};

/**
 * Wake this machine's Codex peers with unread messages. Managed homes use
 * their sender. Under the address's lock, a fixed Desktop or ordinary home
 * posts one nudge unless one of ours already waits. The fixed visit ends
 * there. Only the ordinary home looks up the thread's rollout.
 * Then, if the rollout says the thread may be borrowed, it asks the daemon to
 * load the thread, so that whichever process has it runs the nudge as a turn.
 * The messages stay unread until the thread reads them. One waiting nudge also
 * covers newer mail. Once a borrow times out, defer later borrows on that daemon
 * to the next cycle without increasing their failure counts.
 *
 * Mail that stays unread is attempted again on the reconcile schedule, which
 * re-posts a nudge that has gone and borrows again. Failures are retried after
 * a delay that doubles to five minutes. What it knows about a thread carries
 * over an ordinary rejoin, so a woken thread that rejoins before reading isn't
 * nudged again.
 *
 * Once the mail is read, as by a read inside a running turn, it removes our
 * nudge if it still waits with the ids Codex gave it and our exact text, so
 * it doesn't run as an empty turn. Removal is best effort: it is tried once.
 */
export const deliverOnce = Effect.fn("Codex.deliverOnce")(
  function* (
    {
      localPeers,
      deliverWake,
    }: Pick<Ownership, "localPeers"> & Pick<NativeDelivery, "deliverWake">,
    destinations: CodexDestinations,
    holds: Holds,
    recentRecipients?: Ledger["Service"]["recentRecipients"],
    hints?: {
      readonly takeDirect: () => Iterable<string>;
      readonly unserved: Set<string>;
      readonly repeats: Set<string>;
    }
  ) {
    let sampled = yield* Clock.monotonicTimeNanos;
    const stalled = new Set<CodexConnections["daemon"]>();
    const targets = (yield* localPeers).filter(hasCodexThread);
    const nativeFor = typeof destinations === "function" ? destinations : undefined;
    // A stand-in can have no admission lifetime. One ordinary writer still has
    // just one home, but a set of assignments must distinguish its providers.
    const homeOf = (native: CodexConnections | DesktopQueue) =>
      native.admission ?? (nativeFor || !("daemon" in native) ? undefined : native.daemon);
    // An ordinary rejoin keeps what was learned, but a subagent refusal and failures belong to the join.
    for (const peer of targets) {
      const hold = holds.get(peer.address);
      if (
        nativeFor &&
        hold !== undefined &&
        hold.joinId !== peer.joinId &&
        hold.home === homeOf(nativeFor(peer)) &&
        hold.binding.run === runOf(peer)
      ) {
        holds.set(peer.address, {
          ...hold,
          joinId: peer.joinId,
          refused: false,
          failures: 0,
          until: 0,
        });
      }
    }
    // An earlier daemon timeout gives deferred peers first place in the ordinary sweep.
    const priority = (peer: Subscriber) => (holds.get(peer.address)?.queued?.deferred ? 0 : 1);
    targets.sort((a, b) => priority(a) - priority(b));
    const local = new Map(targets.map((peer) => [peer.address, peer]));
    const remaining = new Set(targets);
    // An early local visit leaves its ordinary slot intact for later remote mail.
    // Track visits separately so another hint still joins the revisit FIFO.
    const seen = new Set<Subscriber>();
    const revisits = new Set<Subscriber>();
    const pendingHints = new Set<Subscriber>();
    const enqueue = (peer: Subscriber) => (seen.has(peer) ? revisits : pendingHints).add(peer);
    // A hot address gets one local extra per sampling interval. Coalesce any
    // further sends until the next sample attempt or an intervening visit.
    const direct = new Map<Subscriber, "ready" | "spent" | "repeat">();
    const collect = (addresses: Iterable<string>) => {
      for (const address of addresses) {
        const peer = local.get(address);
        if (!peer) continue;
        const state = direct.get(peer);
        if (state === undefined) {
          direct.set(peer, "ready");
          enqueue(peer);
        } else if (state === "spent") {
          // Keep waiting repeats in order of the first send after their visit.
          direct.delete(peer);
          direct.set(peer, "repeat");
        }
      }
    };
    // A missed ready revisit keeps its place. Coalesced repeats get only a
    // spare promotion after fresh hints. Resolve both against this roster.
    const repeats = new Set<Subscriber>();
    if (hints) {
      collect(hints.unserved);
      hints.unserved.clear();
      for (const address of hints.repeats) {
        const peer = local.get(address);
        if (peer) repeats.add(peer);
      }
      hints.repeats.clear();
    }
    let promoted = false;
    while (remaining.size > 0) {
      if (hints) collect(hints.takeDirect());
      if (!promoted && recentRecipients !== undefined) {
        const tick = yield* Clock.monotonicTimeNanos;
        if (tick - sampled >= Duration.toNanosUnsafe(POLL_INTERVAL)) {
          sampled = tick;
          const recipients = yield* recentRecipients.pipe(
            Effect.timeout(RECIPIENT_HINT_TIMEOUT),
            Effect.orElseSucceed(() => [])
          );
          // Sampled sends have their own evidence and never wait on a local repeat.
          for (const address of recipients) {
            const target = local.get(address);
            if (target) enqueue(target);
          }
          for (const [target, state] of direct) {
            if (state === "spent") direct.delete(target);
            if (state === "repeat") {
              direct.set(target, "ready");
              enqueue(target);
            }
          }
          if (hints) collect(hints.takeDirect());
        }
      }
      // Start in ordinary order. At most N-1 extras fit between N ordinary slots.
      const ordinary = remaining.values().next().value;
      if (ordinary === undefined) break;
      const next: Subscriber | undefined =
        seen.size === 0 || promoted || priority(ordinary) === 0
          ? undefined
          : (revisits.values().next().value ??
            pendingHints.values().next().value ??
            repeats.values().next().value);
      const peer: Subscriber = next ?? ordinary;
      // Like other local hints, an early repeat preserves the ordinary visit for later mail.
      if (repeats.delete(peer)) direct.set(peer, "ready");
      const ready = direct.get(peer) === "ready";
      // A first visit prompted only by the ledger still consumes its ordinary slot.
      const preserve = ready || seen.has(peer);
      promoted = next !== undefined && !(peer === ordinary && preserve);
      if (!promoted || !preserve) remaining.delete(peer);
      if (ready && !promoted) direct.delete(peer);
      else if (direct.has(peer)) direct.set(peer, "spent");
      seen.add(peer);
      revisits.delete(peer);
      pendingHints.delete(peer);
      const now = yield* Clock.currentTimeMillis;
      // A hint can revisit a stale discovery after a rejoin. Respect the actual holder's
      // refusal and back-off, allowing removal of an unchanged nudge during back-off.
      const available = (
        candidate: Subscriber,
        native: CodexConnections | DesktopQueue,
        binding?: WakeBinding
      ) => {
        const prior = holds.get(candidate.address);
        return (
          !native.admission?.isClosed() &&
          (prior === undefined ||
            prior.home !== homeOf(native) ||
            prior.joinId !== candidate.joinId ||
            (binding !== undefined && !sameWakeBinding(prior.binding, binding)) ||
            (!prior.refused && (prior.until <= now || prior.posted !== undefined)))
        );
      };
      const canVisit = (candidate: Subscriber) =>
        hasCodexThread(candidate) && (!nativeFor || available(candidate, nativeFor(candidate)));
      if (!promoted && !canVisit(peer)) continue;
      // The bus hands over the subscriber as it is now, under the address's lock;
      // what happens belongs to that subscriber, which may have rejoined since `peer` was read.
      let attempted: Subscriber = peer;
      let selected: Pick<Hold, "home" | "binding"> | undefined;
      let authorized = () => true;
      // Only a complete list missing our recent post can request a fresh decision.
      let handoffDeadline: bigint | undefined;
      const select = (subscriber: Subscriber, binding: WakeBinding, unchanged?: () => boolean) => {
        const resolve =
          typeof destinations === "function"
            ? undefined
            : () => assignedTo(destinations.inventory(), subscriber, binding);
        const assignment = resolve?.();
        const target = nativeFor
          ? { kind: "default" as const, native: nativeFor(subscriber) }
          : assignment?.home;
        if (!target) return;
        // A replacement can win the permit while we wait for the second visit.
        // Never give it the old deadline, cleanup receipt or failure charge.
        if (
          handoffDeadline !== undefined &&
          (!authorized() ||
            attempted.joinId !== subscriber.joinId ||
            target.kind !== "default" ||
            !selected ||
            selected.home !== homeOf(target.native) ||
            !sameWakeBinding(selected.binding, binding))
        )
          return;
        attempted = subscriber;
        authorized = () => unchanged?.() !== false && (!resolve || resolve() === assignment);
        if (target.kind === "managed") {
          holds.delete(subscriber.address);
          return target;
        }
        const home = homeOf(target.native);
        selected = { home, binding };
        const prior = holds.get(subscriber.address);
        if (prior && (prior.home !== home || !sameWakeBinding(prior.binding, binding)))
          holds.delete(subscriber.address);
        if (!available(subscriber, target.native)) return;
        return target;
      };
      // Keep the queue observation even if the later rollout lookup or borrow fails.
      let queueObservation: string | undefined;
      const current = () => {
        const hold = holds.get(peer.address);
        return selected &&
          hold !== undefined &&
          hold.home === selected.home &&
          sameWakeBinding(hold.binding, selected.binding)
          ? hold
          : undefined;
      };
      /** The hold, if it is for the attempted join itself: a subagent refusal and the back-off belong to the join. */
      const joined = () => {
        const hold = current();
        return hold?.joinId === attempted.joinId ? hold : undefined;
      };
      /** Changes what is known about the attempted subscriber's thread, keeping the rest. */
      const update = (change: Partial<Hold>) => {
        if (!selected) return;
        const known = current();
        holds.set(peer.address, {
          ...selected,
          joinId: attempted.joinId,
          refused: joined()?.refused ?? false,
          failures: joined()?.failures ?? 0,
          until: joined()?.until ?? 0,
          listener: joined()?.listener,
          covered: known?.covered,
          queued: known?.queued,
          backlog: known?.backlog,
          warned: known?.warned,
          posted: known?.posted,
          ...change,
        });
      };
      const hold = (change: Partial<Hold>) => update({ failures: 0, until: 0, ...change });
      const observeBacklog = ({ messages, cursor }: WakePending) =>
        Effect.gen(function* () {
          const first = messages[0];
          const previous = current()?.backlog;
          const watch = previous?.cursor === cursor ? previous : undefined;
          if (first === undefined || watch?.warned) return;
          const at = yield* Clock.monotonicTimeNanos;
          // Keep our witness even when an earlier, previously suppressed message becomes eligible.
          if (watch === undefined || !messages.some(({ id }) => id === watch.id)) {
            update({ backlog: { cursor, id: first.id, since: at, warned: false } });
          } else if (at - watch.since >= Duration.toNanosUnsafe(UNREAD_WARNING_AGE)) {
            update({ backlog: { ...watch, warned: true } });
            yield* Effect.logWarning(
              `${peer.address} still has unread mail observed at least ${Duration.toMinutes(UNREAD_WARNING_AGE)} minutes ago at the same read position.`
            );
          }
        });
      const post = (
        found: WakePending,
        coverageSince: CoverageSince,
        binding: WakeBinding,
        unchanged: () => boolean
      ) =>
        Effect.gen(function* () {
          const { subscriber } = found;
          const threadId = subscriber.presence.codexThreadId;
          if (threadId === undefined) return undefined;
          const target = select(subscriber, binding, unchanged);
          if (!target) return;
          if (target.kind === "managed") {
            const result = yield* Effect.result(
              target.sender.wake(target.owner, binding, found, authorized)
            );
            if (result._tag === "Failure")
              yield* Effect.logWarning(
                `Could not confirm managed Codex wake for ${subscriber.address}.`
              );
            return;
          }
          const { native } = target;
          if (native.admission?.isClosed()) return undefined;
          const { openQueue } = native;
          yield* observeBacklog(found);
          if ((joined()?.until ?? 0) > now) return undefined;
          const retry = current()?.queued;
          const covered = retry ?? current()?.covered;
          const { news, coverage } = coverageSince(covered?.coverage);
          const again = covered !== undefined && !news;
          const early =
            again && now < covered.at + Duration.toMillis(reconcileDelay(covered.reconciles));
          if (early && (retry === undefined || (retry.recheckAt ?? 0) > now)) return undefined;
          // An unchanged earlier post cannot be borrowed yet. New coverage, a due
          // reconcile and cleanup after an owner read must still inspect the queue.
          if (early && retry !== undefined && target.kind === "default") {
            const { daemon } = target.native;
            const blocked = daemon.blocked?.(threadId);
            if (stalled.has(daemon) || blocked !== undefined) {
              update({ queued: { ...retry, deferred: blocked !== "pending" } });
              return undefined;
            }
          }
          const reconciles = again ? covered.reconciles + (early ? 0 : 1) : 0;
          const start = yield* Clock.monotonicTimeNanos;
          const deadline = handoffDeadline ?? start + Duration.toNanosUnsafe(NUDGE_TIMEOUT);
          if (deadline <= start) return yield* noAnswerWithin("queue nudge", NUDGE_TIMEOUT);
          // The app-server is ended before the lock is released, so an add can't land later.
          const queued = yield* Effect.scoped(
            Effect.gen(function* () {
              const queue = yield* openQueue;
              const ours = formatNudge(subscriber.address);
              // Any nudge of ours covers the mail, but only one this deliverer added is ever removed:
              // the owner can queue our text too.
              const listed = yield* queue.list(threadId);
              const waiting = listed.find(({ text }) =>
                text.startsWith(nudgeHead(subscriber.address))
              );
              let reference = "";
              if (!waiting && early) {
                // A client may have taken it during a failed or deferred borrow.
                // Reconcile at the original deadline. This isn't evidence of a read.
                hold({ covered, queued: undefined });
                return undefined;
              }
              if (!waiting) {
                const marks = native.enrolled
                  ? wakeMarks(binding, found.cursor, found.messages)
                  : undefined;
                if (marks && queue.covered?.(marks)) {
                  // A completed nudge can leave its original mail unread. Keep the ordinary
                  // coverage clock without penalizing the next genuinely new message.
                  hold({
                    covered: { coverage, at: now, reconciles },
                    queued: undefined,
                    posted: undefined,
                  });
                  return undefined;
                }
                if (queue.awaitingCompletion?.(threadId)) {
                  // Leave this new mail uncovered. The next sweep must check the earlier
                  // acceptance again, without treating a running turn as a failed add.
                  hold({ queued: undefined, posted: undefined });
                  return undefined;
                }
                // A resident may have taken our hint and be waiting on this very
                // permit to read the burst. Absence proves neither a read nor a start.
                const submittedAt = yield* Clock.currentTimeMillis;
                if (
                  handoffDeadline === undefined &&
                  news &&
                  joined()?.failures === 0 &&
                  retry?.ours &&
                  retry.coverage.cursor === found.cursor &&
                  !retry.deferred &&
                  (retry.recheckAt ?? 0) > submittedAt
                ) {
                  handoffDeadline = deadline;
                  return undefined;
                }
                // A sent add can have run before we list again. Keep the normal
                // reminder deadline, without claiming ownership for deletion.
                const unanswered = (_id: string, issuedAt = submittedAt) =>
                  update({
                    queued: {
                      coverage,
                      at: issuedAt,
                      recheckAt: undefined,
                      ours: false,
                      deferred: false,
                      reconciles,
                    },
                  });
                if (!authorized()) return undefined;
                const item = yield* queue.add(threadId, ours, unanswered, deadline, marks);
                const previous = current()?.posted;
                update({ posted: postedOf(item) });
                reference = addReferenceSuffix(threadId, ours, item, previous, listed);
              }
              // The resident Desktop alone decides when to consume the item, including after Stop.
              if (target.kind === "desktop") {
                hold({ covered: { coverage, at: now, reconciles }, queued: undefined });
                if (!waiting)
                  yield* Effect.logInfo(
                    `Desktop queue accepted a nudge for ${peer.address}${reference}`
                  );
                return undefined;
              }
              const posted = current()?.posted;
              update({
                queued: {
                  coverage,
                  ours: posted !== undefined && (!waiting || matchesPost(waiting, posted)),
                  at: early ? covered.at : yield* Clock.currentTimeMillis,
                  recheckAt: early ? retry?.recheckAt : undefined,
                  deferred: false,
                  reconciles,
                },
              });
              const observation = waiting
                ? "matching nudge listed"
                : `queue add returned${reference}`;
              queueObservation = observation;
              const { inspect } = yield* queue.rollout(threadId);
              return { added: !waiting, observation, inspect };
            })
          ).pipe(timeLimit("queue nudge", Duration.nanos(deadline - start)));
          if (queued === undefined || target.kind !== "default") return undefined;
          return { native: target.native, threadId, coverage, reconciles, ...queued };
        });
      // Reading the rollout and the borrow run outside the lock: the owner's read needn't wait on them.
      // With the mail read, our nudge would run as an empty turn: remove it if it still waits unchanged.
      const retract = (subscriber: Subscriber, binding: WakeBinding, unchanged: () => boolean) =>
        Effect.gen(function* () {
          const target = select(subscriber, binding, unchanged);
          if (!target || target.kind === "managed") return;
          const { openQueue, admission } = target.native;
          if (admission?.isClosed()) return;
          if (current()?.backlog !== undefined || current()?.queued !== undefined)
            update({ backlog: undefined, queued: undefined });
          const posted = current()?.posted;
          const threadId = subscriber.presence.codexThreadId;
          if (posted === undefined || threadId === undefined) return;
          update({ posted: undefined });
          const cleared = current();
          const outcome = yield* Effect.scoped(
            Effect.gen(function* () {
              // Only admission can prove no helper ran. Once opened, even an
              // uncertain list or delete consumes this evidence permanently.
              const queue = yield* openQueue.pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    if (error.helperDeferred && cleared && current() === cleared && authorized())
                      update({ posted });
                  })
                )
              );
              const item = (yield* queue.list(threadId)).find(({ id }) => id === posted.id);
              if (item === undefined) return "recorded nudge not listed";
              if (!matchesPost(item, posted)) {
                return "listed item no longer matched; left unchanged";
              }
              if (!authorized()) return "withdrawn route; left unchanged";
              return (yield* queue.remove(threadId, posted.id))
                ? "Codex reported deletion"
                : "Codex did not confirm deletion";
            })
          ).pipe(timeLimit("remove nudge", NUDGE_TIMEOUT), Effect.result);
          const observation =
            outcome._tag === "Success" ? outcome.success : `${outcome.failure.method} failed`;
          yield* Effect.logInfo(
            `Codex nudge cleanup for ${peer.address}: ${observation} (no unread mail at this check)`
          );
        });
      let missingListener = false;
      const waking = Effect.gen(function* () {
        const visit = deliverWake(peer.address, post, {
          // Only the locked holder can rule out both posting and cleanup. A
          // positive match grants nothing: select checks the inventory again.
          accepts: (candidate, binding) => {
            if (!canVisit(candidate)) return false;
            if (typeof destinations === "function") return true;
            const home = assignedTo(destinations.inventory(), candidate, binding)?.home;
            return (
              home !== undefined &&
              (home.kind === "managed" || available(candidate, home.native, binding))
            );
          },
          idle: retract,
        });
        let posted = yield* visit;
        if (handoffDeadline !== undefined) {
          // The helper has closed and the permit is free. Re-read the holding,
          // mailbox and queue immediately, even if no more ledger events arrive.
          yield* Effect.yieldNow;
          if (!authorized()) return undefined;
          posted = yield* visit;
        }
        if (posted === undefined) return undefined;
        const { daemon, admission } = posted.native;
        if (!authorized() || admission?.isClosed()) return undefined;
        const resume = yield* posted.inspect;
        if (!authorized() || admission?.isClosed()) return undefined;
        if (!resume.compatible) return { ...posted, resume, borrowed: undefined };
        const listener = joined()?.listener;
        const pending = current()?.queued;
        if (listener && pending && listener.until > now) {
          update({ queued: { ...pending, recheckAt: listener.until, deferred: true } });
          return undefined;
        }
        const borrowed = stalled.has(daemon)
          ? "skipped"
          : yield* daemon.borrow(posted.threadId).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  missingListener =
                    !!posted.native.enrolled && !!pending?.ours && notListening(error);
                  if (!managerDeferred(error) && timedOut(error)) stalled.add(daemon);
                })
              )
            );
        if (borrowed === "skipped" || borrowed === "full" || borrowed === "pending") {
          const queued = current()?.queued;
          if (queued) update({ queued: { ...queued, deferred: borrowed !== "pending" } });
          const why =
            borrowed === "skipped"
              ? "a timeout this cycle"
              : borrowed === "full"
                ? "unanswered resume limit reached"
                : "previous resume still pending";
          yield* Effect.logWarning(
            `Codex borrow deferred for ${peer.address}: ${posted.observation}; not tried (${why}).`
          );
          return undefined;
        }
        return { ...posted, resume, borrowed };
      });
      const outcome = yield* Effect.result(
        Effect.provideService(waking, CodexRouteCurrent, () => authorized())
      );
      // Stop stale work, but keep a post already made. Only a fresh selection of the
      // very same home and binding can use it, including after an ordinary renewal.
      if (!authorized()) continue;

      if (outcome._tag === "Success") {
        const woken = outcome.success;
        if (woken === undefined) continue;
        const at = yield* Clock.currentTimeMillis;
        const ineligible = woken.resume.compatible ? undefined : woken.resume.reason;
        const warned = ineligible !== undefined && current()?.warned === ineligible;
        // A previous pass may already have posted before a deferred borrow.
        const queued = current()?.queued;
        hold({
          queued:
            woken.borrowed === "resident" && queued && queued.recheckAt === undefined
              ? { ...queued, recheckAt: at + Duration.toMillis(RESIDENT_RECHECK) }
              : undefined,
          covered: { coverage: woken.coverage, at, reconciles: woken.reconciles },
          warned: ineligible,
          listener: undefined,
        });
        const doing = woken.reconciles > 0 ? "Codex wake reconcile" : "Codex wake attempt";
        if (ineligible !== undefined) {
          if (!warned) {
            yield* Effect.logWarning(
              `Not borrowing ${peer.address}'s Codex thread: ${ineligible.replaceAll(woken.threadId, "<thread>")}.`
            );
          }
          if (woken.added) {
            yield* Effect.logInfo(
              `${doing} for ${peer.address}: ${woken.observation}; not borrowing`
            );
          }
        } else if (woken.borrowed === "resident") {
          yield* Effect.logInfo(
            `${doing} for ${peer.address}: ${woken.observation}; daemon listed thread, resume deferred`
          );
        } else if (woken.borrowed === "loaded") {
          yield* Effect.logInfo(
            `${doing} for ${peer.address}: ${woken.observation}; daemon accepted thread/resume`
          );
        } else {
          yield* Effect.logInfo(
            `${doing} for ${peer.address}: ${woken.observation}; daemon reported an active writer`
          );
        }
        continue;
      }
      const error = outcome.failure;
      if (error._tag !== "CodexError") {
        yield* Effect.logWarning(`Could not nudge ${peer.address}: ${error.message}`);
        continue;
      }
      // Codex names the thread in some errors; logs name the address instead.
      const threadId = attempted.presence.codexThreadId;
      const reason =
        threadId === undefined ? error.message : error.message.replaceAll(threadId, "<thread>");
      if (noDirectInput(error)) {
        hold({ refused: true });
        yield* Effect.logWarning(
          `Not waking ${peer.address}: its Codex thread takes no direct input (${reason}). No more nudges for this join.`
        );
        continue;
      }
      // A failed manager check is local to this peer. Try again after one poll,
      // then back off repeated failures without losing cleanup or reminder state.
      const deferred = error.helperDeferred || managerDeferred(error);
      const previous = missingListener ? joined()?.listener?.failures : joined()?.failures;
      const failures = (previous ?? 0) + 1;
      const first = deferred ? POLL_INTERVAL : FIRST_RETRY;
      const delay = Duration.min(Duration.times(first, 2 ** (failures - 1)), LAST_RETRY);
      const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(delay);
      const queued = queueObservation === undefined ? "" : `${queueObservation}; `;
      const pending = current()?.queued;
      if (missingListener && pending) {
        // The queue accepted this nudge. Preserve its retry deadline without blocking
        // new mail or terminal reconciliation behind the daemon socket.
        hold({
          listener: { failures, until },
          queued: { ...pending, recheckAt: until, deferred: true },
        });
        yield* Effect.logWarning(
          `Codex borrow deferred for ${peer.address}: ${queued}${reason}. Next borrow in ${Duration.format(delay)}.`
        );
        continue;
      }
      if (deferred) {
        const warned = current()?.warned === reason;
        update({ failures, until, warned: reason });
        if (!warned)
          yield* Effect.logWarning(`Codex wake deferred for ${peer.address}: ${queued}${reason}`);
        continue;
      }
      update({ failures, until });
      yield* Effect.logWarning(
        `Codex wake step failed for ${peer.address}: ${queued}${error.method}: ${reason}. Next attempt in ${Duration.format(delay)}.`
      );
    }
    // An intervening visit has already spent its repeat.
    if (hints) {
      for (const peer of revisits) hints.unserved.add(peer.address);
      for (const [peer, state] of direct) if (state === "repeat") hints.repeats.add(peer.address);
    }
  },
  Effect.provideService(NativePresenceRead, true)
);
