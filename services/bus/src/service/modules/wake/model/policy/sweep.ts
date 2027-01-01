import { type Ledger, POLL_INTERVAL } from "@agent-bus/store/contract";
import { Clock, Duration, Effect } from "effect";
import type { Subscriber } from "../../../../model/policy/subscriptions";
import { RECIPIENT_HINT_TIMEOUT } from "./timing.ts";

export interface SweepHints {
  readonly takeDirect: () => Iterable<string>;
  readonly unserved: Set<string>;
  readonly repeats: Set<string>;
}

/** One installation's pass. Run the returned Effect serially until it returns
 * undefined. Keep the hints across passes, but rediscover the roster each time.
 * Selection only orders visits. The caller rechecks the current holder. */
export function makeSweep({
  peers,
  startedAt,
  deferred,
  recentRecipients,
  hints,
}: {
  readonly peers: readonly Subscriber[];
  readonly startedAt: bigint;
  readonly deferred?: (peer: Subscriber) => boolean;
  readonly recentRecipients?: Ledger["Service"]["recentRecipients"];
  readonly hints?: SweepHints | undefined;
}) {
  let sampled = startedAt;
  const priority = (peer: Subscriber) => (deferred?.(peer) ? 0 : 1);
  const targets = [...peers].sort((a, b) => priority(a) - priority(b));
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
  // A direct offer can arrive after its peer was sampled. Keep pending order
  // among direct peers and spend the preference only when it changes the visit.
  let preferredDirect = false;
  const firstVisit = () => {
    const first = pendingHints.values().next().value;
    if (preferredDirect || direct.size === 0) return first;
    for (const peer of pendingHints) {
      if (direct.get(peer) !== "ready") continue;
      preferredDirect = peer !== first;
      return peer;
    }
    return first;
  };
  let promoted = false;

  return Effect.gen(function* () {
    const ordinary = remaining.values().next().value;
    if (ordinary === undefined) {
      // Carry hints only after the caller finishes the last visit. An
      // intervening visit has already spent its repeat.
      if (hints) {
        for (const peer of revisits) hints.unserved.add(peer.address);
        for (const [peer, state] of direct) if (state === "repeat") hints.repeats.add(peer.address);
        revisits.clear();
        direct.clear();
      }
      return undefined;
    }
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
    const next: Subscriber | undefined =
      seen.size === 0 || promoted || priority(ordinary) === 0
        ? undefined
        : (revisits.values().next().value ?? firstVisit() ?? repeats.values().next().value);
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
    return { peer, promoted };
  });
}

export type Sweep = ReturnType<typeof makeSweep>;
