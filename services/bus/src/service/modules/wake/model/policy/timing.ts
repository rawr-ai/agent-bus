import { RELEASE_SECONDS } from "@agent-bus/native/contract";
import { Duration } from "effect";

/** Extra work allowed for direct-recipient hints between slow peer checks. */
export const RECIPIENT_HINT_TIMEOUT = Duration.seconds(2);
/**
 * The deadline for a whole nudge (start, list, add) or removal, which holds the
 * address's lock: an owner's read waits behind it, well inside a CLI call.
 */
export const NUDGE_TIMEOUT = Duration.seconds(6);
/** Give a resident thread its release window before rechecking a waiting nudge. */
export const RESIDENT_RECHECK = Duration.seconds(RELEASE_SECONDS + 1);
/** The back-off after a failed attempt: the first delay, doubling with each consecutive failure. */
export const FIRST_RETRY = Duration.seconds(30);
/** The longest back-off. */
export const LAST_RETRY = Duration.minutes(5);
/**
 * How long after an attempt covered some unread mail it is attempted again
 * while that mail stays unread: 5 minutes, then 15, then every hour.
 */
export const RECONCILE = [Duration.minutes(5), Duration.minutes(15), Duration.minutes(60)] as const;
/** How far apart two observations of the same eligible unread mail must be before warning. */
export const UNREAD_WARNING_AGE = Duration.minutes(80);
