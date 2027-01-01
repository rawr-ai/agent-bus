import {
  MAX_DISPATCH_BYTES,
  type NextVisit,
  type StationVisit,
  sameWakeBinding,
  type VisitReport,
  type VisitResult,
  type WakeBinding,
} from "@agent-bus/protocol/wake";
import { type Ledger, POLL_INTERVAL } from "@agent-bus/store/contract";
import { Clock, Duration, Effect, Option, Queue, Semaphore, Stream } from "effect";
import type { Ownership } from "../../../../model/policy";
import { NativePresenceRead } from "../../../../model/policy/native-activity";
import type { Subscriber } from "../../../../model/policy/subscriptions";
import type { NativeDelivery } from "./delivery";
import { wakeMarks } from "./inventory";
import { afterResident, type Covered, type QueueCheck, reminderDue, retryDelay } from "./reminders";
import { makeSweep, type Sweep } from "./sweep";
import { RESIDENT_RECHECK } from "./timing";

// Inspection includes permit acquisition and the ten-second history read.
// The station's native post has its own deadline after discovery.
const INSPECTION_TIMEOUT = Duration.seconds(15);
const PULL_TIMEOUT = Duration.seconds(20);

interface Pull {
  readonly startBefore: bigint;
  readonly wait: boolean;
  advanced: boolean;
}

interface Reminder extends Covered {
  readonly queued?: QueueCheck | undefined;
}

interface Progress {
  readonly binding: WakeBinding;
  readonly joinId: string;
  readonly posted: boolean;
  readonly cleanupAfter?: number;
  readonly failures: number;
  readonly until: number;
  readonly refused?: boolean;
  readonly deferred?: boolean;
  readonly reminder?: Reminder | undefined;
}

const eligible = ({ presence }: Subscriber) =>
  presence.runtime === "codex" &&
  Boolean(presence.session) &&
  presence.codexThreadId === presence.session;

const idle = { status: "IDLE" } as const;
const unknown = { status: "UNKNOWN" } as const;

interface Offer {
  readonly candidate: StationVisit;
  readonly prior: Progress;
  readonly reminder?: Reminder;
}

/** A report spends only the visit it answers. It can delay a reminder or
 * suggest cleanup. Neither the report nor the visit can authorize an action. */
function reported(
  { prior: previous, candidate, reminder: offered }: Offer,
  report: VisitReport,
  now: number
): Progress {
  const { binding, joinId } = previous;
  const base = { binding, joinId, posted: report.posted, failures: 0, until: 0 };
  // A helper can be busy before spending the cleanup receipt. Allow a
  // later cleanup without delaying a new message for this same address.
  if (!offered && report.posted)
    return { ...base, cleanupAfter: now + Duration.toMillis(POLL_INTERVAL) };
  if (!offered || report.outcome === "idle") return base;
  // Only a recheck can find a previously submitted item gone. An add
  // that stopped before submission has no evidence of coverage.
  const outcome =
    report.outcome === "absent" && candidate.action !== "recheck" ? "failed" : report.outcome;
  const { coverage, at, reconciles } = offered;
  const covered = { coverage, at, reconciles };
  const pending = offered.queued ?? { recheckAt: undefined };
  switch (outcome) {
    case "refused":
      return { ...base, refused: true };
    case "failed":
    case "deferred":
    case "borrow-failed":
    case "borrow-deferred":
    case "unknown": {
      // Failure before discovery proves nothing about this visit. A listed
      // nudge or a possibly submitted post can already have been consumed.
      const deferred = outcome === "deferred" || outcome === "borrow-deferred";
      const failures = previous.failures + 1;
      const until = now + Duration.toMillis(retryDelay(deferred, failures));
      const reminder =
        outcome === "failed" || outcome === "deferred"
          ? previous.reminder
          : { ...covered, queued: pending };
      return { ...base, failures, until, deferred, reminder };
    }
    case "pending":
    case "full":
      // There is no new borrow failure to charge. Bound the next pull even
      // when this is the only station peer and the daemon remains busy.
      return {
        ...base,
        deferred: outcome === "full",
        reminder: { ...covered, queued: { recheckAt: now + Duration.toMillis(RESIDENT_RECHECK) } },
      };
    case "resident":
      return { ...base, reminder: { ...covered, queued: afterResident(pending, now) } };
    case "absent":
    case "covered":
      return { ...base, reminder: covered };
  }
}

/** One fair pass per authenticated installation. The authority keeps the roster,
 * unread identity and clocks. Only one useful visit crosses the link at a time. */
export function makeVisitPull(
  { localPeers }: Pick<Ownership, "localPeers">,
  deliverWake: NativeDelivery["deliverWake"],
  changes: Ledger["Service"]["changes"],
  {
    take: takeDirect,
    recentRecipients,
  }: {
    readonly take: () => Iterable<string>;
    readonly recentRecipients: Ledger["Service"]["recentRecipients"];
  }
) {
  const serial = Semaphore.makeUnsafe(1);
  const hints = { takeDirect, unserved: new Set<string>(), repeats: new Set<string>() };
  const progress = new Map<string, Progress>();
  let sweep: Sweep | undefined;
  let healthyPass = false;
  let inspecting: Subscriber | undefined;
  let offer: Offer | undefined;

  const current = (binding: WakeBinding, joinId: string): Progress => {
    const old = progress.get(binding.address);
    if (old && sameWakeBinding(old.binding, binding)) {
      if (old.joinId === joinId) return old;
      return { binding, joinId, posted: old.posted, reminder: old.reminder, failures: 0, until: 0 };
    }
    return { binding, joinId, failures: 0, until: 0, posted: false };
  };

  const visit = (peer: Subscriber) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let selected: Offer | undefined;
      const select = (
        prior: Progress,
        revision: string | null,
        action: StationVisit["action"],
        marks: readonly string[],
        reminder?: Reminder
      ) => {
        const candidate: StationVisit = {
          status: "VISIT",
          visit: Bun.randomUUIDv7(),
          binding: prior.binding,
          joinId: prior.joinId,
          prior: revision,
          action,
          marks,
        };
        if (Buffer.byteLength(JSON.stringify(candidate)) > MAX_DISPATCH_BYTES) return;
        selected = { candidate, prior, ...(reminder && { reminder }) };
      };
      yield* deliverWake(
        peer.address,
        (pending, since, binding, unchanged, revision) =>
          Effect.sync(() => {
            if (revision === undefined || !unchanged()) return;
            const prior = current(binding, pending.subscriber.joinId);
            if (prior.refused || prior.until > now) return;
            const last = prior.reminder;
            const due = reminderDue(now, since, last, last?.queued);
            if (!due) return;
            const { coverage, at, reconciles, early } = due;
            const reminder = { coverage, at, reconciles, queued: early ? last?.queued : undefined };
            select(
              prior,
              revision,
              early ? "recheck" : "add",
              wakeMarks(binding, pending.cursor, pending.messages),
              reminder
            );
          }),
        {
          accepts: (subscriber, binding) => {
            if (!eligible(subscriber)) return false;
            const prior = current(binding, subscriber.joinId);
            return prior.posted || (!prior.refused && prior.until <= now);
          },
          idle: (subscriber, binding, unchanged, revision) =>
            Effect.sync(() => {
              if (revision === undefined || !unchanged()) return;
              const prior = current(binding, subscriber.joinId);
              if (prior.posted) {
                if ((prior.cleanupAfter ?? 0) <= now) select(prior, revision, "remove", []);
              } else if (!prior.refused) progress.delete(binding.address);
            }),
        }
      );
      return selected;
    });

  const pass = Effect.fnUntraced(function* (pull: Pull) {
    if (!sweep) {
      const startedAt = yield* Clock.monotonicTimeNanos;
      // After a late signal or the old tail, leave fresh discovery to the next pull.
      if (startedAt >= pull.startBefore) return pull.advanced ? idle : unknown;
      const peers = (yield* localPeers).filter(eligible);
      const active = new Set(peers.map((peer) => peer.address));
      for (const key of progress.keys()) if (!active.has(key)) progress.delete(key);
      healthyPass = peers.length === 0;
      sweep = makeSweep({
        peers,
        startedAt,
        hints,
        ...(recentRecipients && { recentRecipients }),
        deferred: (peer) => progress.get(peer.address)?.deferred === true,
      });
    }
    while (true) {
      // The pass may outlive an HTTP request. Only the peer's own limit or
      // a completed inspection spends its slot. A disconnect retries this
      // inspection before a new roster can put the same slow peers first.
      inspecting ??= (yield* sweep)?.peer;
      if (!inspecting) break;
      // Selection can sample recipients. Check the remaining time after it
      // and retain the slot for a full inspection on the next pull.
      if ((yield* Clock.monotonicTimeNanos) >= pull.startBefore)
        return pull.wait && pull.advanced ? idle : unknown;
      const result = yield* visit(inspecting).pipe(
        Effect.timeout(INSPECTION_TIMEOUT),
        Effect.result
      );
      inspecting = undefined;
      pull.advanced = true;
      if (result._tag === "Failure") continue;
      healthyPass = true;
      const selected = result.success;
      if (selected) {
        offer = selected;
        return selected.candidate;
      }
    }
    sweep = undefined;
    // A pass in which every peer failed cannot establish an idle roster.
    if (!healthyPass) return unknown;
    pull.advanced = true;
    return undefined;
  });

  return ({ report, wait }: NextVisit): Effect.Effect<VisitResult> =>
    Effect.suspend(() => {
      let waiting = false;
      return Effect.gen(function* () {
        const pull = {
          startBefore:
            (yield* Clock.monotonicTimeNanos) +
            Duration.toNanosUnsafe(PULL_TIMEOUT) -
            Duration.toNanosUnsafe(INSPECTION_TIMEOUT),
          wait,
          advanced: false,
        };
        if (report !== undefined) {
          if (!offer || report.visit !== offer.candidate.visit) return unknown;
          const now = yield* Clock.currentTimeMillis;
          progress.set(offer.prior.binding.address, reported(offer, report, now));
        }
        // An explicit reconnect without a report cannot spend the proposal.
        offer = undefined;
        if (!wait) return (yield* pass(pull)) ?? idle;
        // Subscribe before discovery. On reconnect finish the old tail, then
        // revisit addresses passed before this subscription, even at the same head.
        const signals = yield* Stream.toQueue(changes, { capacity: 1, strategy: "sliding" });
        if (sweep) {
          const result = yield* pass(pull);
          if (result) return result;
        }
        while (true) {
          const result = yield* pass(pull);
          if (result) return result;
          waiting = true;
          yield* Queue.take(signals);
          waiting = false;
        }
      }).pipe(
        Effect.scoped,
        Effect.provideService(NativePresenceRead, true),
        Effect.timeoutOption(PULL_TIMEOUT),
        Effect.map(Option.getOrElse(() => (waiting ? idle : unknown))),
        Effect.orElseSucceed(() => unknown)
      );
    }).pipe(
      serial.withPermitsIfAvailable(1),
      Effect.map(Option.getOrElse(() => unknown)),
      Effect.withSpan("Bus.stationVisit")
    );
}
