import { Duration } from "effect";

/** Each request to `serve`'s own app-server. */
export const QUEUE_TIMEOUT = Duration.seconds(2);
/** How long `serve`'s app-server has to exit once its input ends, before it is killed. */
export const APP_SERVER_EXIT_GRACE = Duration.millis(500);
/** The most queue pages one listing reads: more than a queue of a person's own making would fill. */
export const MAX_PAGES = 20;
/** The items each queue page asks for. */
export const QUEUE_PAGE_SIZE = 100;

/** How long reading a rollout may take; it holds up the other peers' turns in the cycle. */
export const READ_TIMEOUT = Duration.seconds(5);
/** The first record holds the base instructions; one longer than this many bytes isn't read. */
export const MAX_FIRST_LINE = 8 * 1024 * 1024;
/** Read the first record and probe the tail in small chunks. */
export const ROLLOUT_CHUNK = 64 * 1024;
/** Amortize file reads when the tail lacks the settings or status. */
export const ROLLOUT_SCAN_CHUNK = 1024 * 1024;

/** A load's deadline, so a wedged daemon can't hold up the other peers. */
export const BORROW_TIMEOUT = Duration.seconds(15);
/** Extra time to receive a sent resume's reply after the delivery stops waiting. */
export const RESUME_GRACE = Duration.seconds(2);
/** The extra time a borrow has when it must start the daemon first. */
export const START_TIMEOUT = Duration.seconds(10);
/** The daemon is releasing the thread; it is gone within milliseconds. */
export const CLOSING_RETRY = Duration.seconds(1);
/** Unsubscribing only hastens the release, so it isn't waited on long. */
export const UNSUBSCRIBE_TIMEOUT = Duration.seconds(2);
/** Active loads plus unanswered cutoffs that still occupy a slot. */
export const MAX_BORROWS = 4;
