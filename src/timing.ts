import { Duration } from "effect";

/**
 * Every timeout, retry, delay, schedule and limit of delivery, the Claude
 * wake, `serve` and the MCP and CLI calls, by the name the docs' table of
 * timeouts and schedules gives it. The store's own query and read bounds stay
 * beside the store code (`resources/store/providers/fluree/adapter.ts`).
 */

// The ledger's change stream (`resources/store/providers/fluree/adapter.ts`).

/** The tick merged into the change stream: each runs a delivery cycle and a pass of every waiting `bus_wake`. */
export const POLL_INTERVAL = Duration.seconds(15);
/** The pause before reconnecting Fluree's event stream. */
export const RECONNECT_INTERVAL = Duration.seconds(5);

// The MCP layer and the CLI (`mcp.ts`, `serve.ts`, `client.ts`, `claude.ts`).

/** Maximum wait for news in `bus_wake` and for arrivals after the first read in `bus_wait`. */
export const MAX_WAIT_SECONDS = 50;
/** `bus_history`'s default number of messages. */
export const DEFAULT_HISTORY_LIMIT = 50;
/** The HTTP server's idle timeout, long enough for the longest wait; Bun's default is 10 s. */
export const IDLE_TIMEOUT_SECONDS = MAX_WAIT_SECONDS + 15;
/** The deadline of one CLI call to `serve`. */
export const CALL_TIMEOUT_SECONDS = 30;
/** One saved-query call, including its wait for the query permit and both ledger pins. */
export const SAVED_QUERY_DEADLINE_SECONDS = 15;
/** Whole synchronous compact recovery, including stdin, connection and tool discovery. */
export const COMPACT_DEADLINE = Duration.seconds(4);
/** Complete compact context including its trailing newline; overflow emits nothing. */
export const COMPACT_OUTPUT_BYTES = 2048;
/** The Claude wake hook's deadline for one `bus_wake` call. */
export const WAKE_CALL_TIMEOUT_SECONDS = MAX_WAIT_SECONDS + 5;
/** The pause between the hook's failing calls. */
export const WAKE_RETRY = Duration.seconds(5);
/** How long failing calls are retried before the hook gives up until the session's next arming point. */
export const WAKE_FAILING_FOR = Duration.minutes(10);

/** Extra work allowed for direct-recipient hints between slow peer checks. */
export const RECIPIENT_HINT_TIMEOUT = Duration.seconds(2);

// Posting and removing a Codex nudge (`codex.ts`).

/** Each request to `serve`'s own app-server. */
export const QUEUE_TIMEOUT = Duration.seconds(2);
/**
 * The deadline for a whole nudge (start, list, add) or removal, which holds the
 * address's lock: an owner's read waits behind it, well inside a CLI call.
 */
export const NUDGE_TIMEOUT = Duration.seconds(6);
/** How long `serve`'s app-server has to exit once its input ends, before it is killed. */
export const APP_SERVER_EXIT_GRACE = Duration.millis(500);
/** The most queue pages one listing reads: more than a queue of a person's own making would fill. */
export const MAX_PAGES = 20;
/** The items each queue page asks for. */
export const QUEUE_PAGE_SIZE = 100;

// Reading a rollout for eligibility (`rollout.ts`).

/** How long reading a rollout may take; it holds up the other peers' turns in the cycle. */
export const READ_TIMEOUT = Duration.seconds(5);
/** The first record holds the base instructions; one longer than this many bytes isn't read. */
export const MAX_FIRST_LINE = 8 * 1024 * 1024;
/** The bytes read at a time, backwards from a rollout's end. */
export const ROLLOUT_CHUNK = 64 * 1024;

// Borrowing a thread through the daemon (`codex.ts`).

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
/** How long the daemon keeps a borrowed thread loaded once it is idle and unsubscribed. */
export const RELEASE_SECONDS = 5;
/** Give a resident thread its release window before rechecking a waiting nudge. */
export const RESIDENT_RECHECK = Duration.seconds(RELEASE_SECONDS + 1);
/** Concurrent loads retained by one deliverer, including late replies. */
export const MAX_BORROWS = 4;

// The deliverer's schedules (`codex.ts`).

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
