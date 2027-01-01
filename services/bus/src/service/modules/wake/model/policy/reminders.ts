import { POLL_INTERVAL } from "@agent-bus/store/contract";
import { Duration } from "effect";
import type { Coverage, CoverageSince } from "./delivery";
import { FIRST_RETRY, LAST_RETRY, RECONCILE, RESIDENT_RECHECK } from "./timing";

/** Unread mail an attempt covered, and when. */
export interface Covered {
  /** The eligible mail it covered, while unread, and the read position then. */
  readonly coverage: Coverage;
  readonly at: number;
  /** The attempts since the first, on the reconcile schedule. */
  readonly reconciles: number;
}

export interface QueueCheck {
  readonly recheckAt: number | undefined;
}

/** A new read position or eligible message can prompt another post. A queue
 * check before the normal reminder may never replace a vanished nudge. */
export function reminderDue(
  now: number,
  since: CoverageSince,
  previous: Covered | undefined,
  queued: QueueCheck | undefined
) {
  const { news, coverage } = since(previous?.coverage);
  if (previous === undefined || news)
    return { news, coverage, early: false, at: now, reconciles: 0 };
  const { at, reconciles } = previous;
  const delay = RECONCILE[Math.min(reconciles, RECONCILE.length - 1)] ?? Duration.minutes(60);
  if (now >= at + Duration.toMillis(delay))
    return { news, coverage, early: false, at: now, reconciles: reconciles + 1 };
  if (!queued || (queued.recheckAt ?? 0) > now) return;
  return { news, coverage, early: true, at, reconciles };
}

/** One early check for a thread that may have been handing back. */
export const afterResident = <Q extends QueueCheck>(queued: Q | undefined, now: number) =>
  queued && queued.recheckAt === undefined
    ? { ...queued, recheckAt: now + Duration.toMillis(RESIDENT_RECHECK) }
    : undefined;

export const retryDelay = (deferred: boolean, failures: number) =>
  Duration.min(
    Duration.times(deferred ? POLL_INTERVAL : FIRST_RETRY, 2 ** (failures - 1)),
    LAST_RETRY
  );
