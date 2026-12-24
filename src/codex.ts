import { homedir } from "node:os";
import { join } from "node:path";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { Bus, type Coverage, type CoverageSince, type WakePending } from "./Bus.ts";
import type { Subscriber } from "./domain.ts";
import { RequestOrigin } from "./fluree-request-summary.ts";
import { Ledger, NativePresenceRead } from "./Ledger.ts";
import { defaultCodex } from "./managed-codex.ts";
import { readEligibility, type Stored } from "./rollout.ts";
import {
  APP_SERVER_EXIT_GRACE,
  BORROW_TIMEOUT,
  CLOSING_RETRY,
  FIRST_RETRY,
  LAST_RETRY,
  MAX_BORROWS,
  MAX_PAGES,
  NUDGE_TIMEOUT,
  POLL_INTERVAL,
  QUEUE_PAGE_SIZE,
  QUEUE_TIMEOUT,
  RECIPIENT_HINT_TIMEOUT,
  RECONCILE,
  RELEASE_SECONDS,
  RESIDENT_RECHECK,
  RESUME_GRACE,
  START_TIMEOUT,
  UNREAD_WARNING_AGE,
  UNSUBSCRIBE_TIMEOUT,
} from "./timing.ts";
import { VERSION } from "./version.ts";

export class CodexError extends Schema.TaggedError<CodexError>()("CodexError", {
  method: Schema.String,
  message: Schema.String,
}) {}

const Reply = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    // Requests from the app-server carry their own ids; they are not replies.
    method: Schema.optionalKey(Schema.Unknown),
    result: Schema.optionalKey(Schema.Unknown),
    error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
  })
);
const decodeReply = Schema.decodeUnknownOption(Reply);

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

type Resolve = (reply?: {
  readonly result?: unknown;
  readonly error?: { readonly message: string };
}) => void;

/** A transport close cannot tell us whether a sent request ran. */
interface RequestProgress {
  sent: boolean;
  answered: boolean;
  readonly accepts: (result: unknown) => boolean;
}

const timeLimit =
  (method: string, timeout: Duration.Duration) =>
  <A, R>(effect: Effect.Effect<A, CodexError, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new CodexError({ method, message: `no answer within ${Duration.format(timeout)}` })
        ),
    });

/**
 * JSON-RPC over a connection that carries one message per `write`. The
 * transport passes each incoming message to `receive`, and calls `closed` when
 * it ends, which fails every request still waiting.
 */
const rpc = (write: (text: string) => void, timeout: Duration.Duration) => {
  const pending = new Map<number, Resolve>();
  let nextId = 0;
  let ended = false;

  const receive = (text: string) => {
    const reply = decodeReply(text);
    if (Option.isNone(reply) || reply.value.method !== undefined) return;
    if ((reply.value.result === undefined) === (reply.value.error === undefined)) return;
    pending.get(reply.value.id)?.(reply.value);
  };
  const closed = () => {
    ended = true;
    for (const resolve of pending.values()) resolve();
    pending.clear();
  };

  const request = (method: string, params: unknown, limit = timeout, progress?: RequestProgress) =>
    Effect.callback<unknown, CodexError>((resume) => {
      if (ended) {
        resume(Effect.fail(new CodexError({ method, message: "connection closed" })));
        return;
      }
      const id = ++nextId;
      pending.set(id, (reply) => {
        if (reply === undefined) {
          resume(Effect.fail(new CodexError({ method, message: "connection closed" })));
          return;
        }
        if (progress) {
          if (reply.error === undefined && !progress.accepts(reply.result)) return;
          progress.answered = true;
        }
        pending.delete(id);
        resume(
          reply.error === undefined
            ? Effect.succeed(reply.result)
            : Effect.fail(new CodexError({ method, message: reply.error.message }))
        );
      });
      try {
        write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        if (progress) progress.sent = true;
      } catch (cause) {
        pending.delete(id);
        resume(Effect.fail(new CodexError({ method, message: String(cause) })));
      }
      return Effect.sync(() => pending.delete(id));
    }).pipe(timeLimit(method, limit));

  /** Opens the session, with the experimental methods (`thread/queue/*`) unlocked when asked. */
  const initialize = (experimentalApi: boolean) =>
    Effect.gen(function* () {
      yield* request("initialize", {
        clientInfo: { name: "agent-bus", title: "agent-bus", version: VERSION },
        capabilities: experimentalApi ? { experimentalApi } : null,
      });
      yield* Effect.try({
        try: () => write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" })),
        catch: (cause) => new CodexError({ method: "initialized", message: String(cause) }),
      });
      return { request, isClosed: () => ended };
    });

  return { receive, closed, initialize };
};

/**
 * A Codex app-server of this process's own, on stdio, as `codex queue` starts
 * internally: it needs no daemon and loads no thread unless asked to. The
 * scope ends it, waiting for it to exit, so nothing it was asked to do can
 * land after the scope closes.
 */
const appServer = (codex: string | undefined, timeout: Duration.Duration) =>
  Effect.gen(function* () {
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          // The queue needs no plugins; a startup marketplace lookup can outlive this child.
          Bun.spawn([codex ?? defaultCodex(), "app-server", "--disable", "plugins"], {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
          }),
        catch: (cause) => new CodexError({ method: "app-server", message: String(cause) }),
      }),
      (child) =>
        Effect.promise(async () => {
          try {
            child.stdin.end();
          } catch {
            // Already gone.
          }
          // It exits when its input ends; one that doesn't is killed.
          const exited = await Promise.race([
            child.exited.then(() => true),
            Bun.sleep(Duration.toMillis(APP_SERVER_EXIT_GRACE)),
          ]);
          if (exited !== true) child.kill("SIGKILL");
          await child.exited;
        })
    );
    const client = rpc((text) => {
      child.stdin.write(`${text}\n`);
      // A process that has gone can reject the flush later; its requests fail as closed.
      const flushed = child.stdin.flush();
      if (flushed instanceof Promise) flushed.catch(() => undefined);
    }, timeout);
    // One message per line.
    void (async () => {
      const decoder = new TextDecoder();
      let buffered = "";
      for await (const chunk of child.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
          client.receive(buffered.slice(0, end));
          buffered = buffered.slice(end + 1);
        }
      }
    })()
      .catch(() => undefined)
      .finally(client.closed);
    // The end of its stderr says why one that fails to start did.
    let stderr = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of child.stderr) {
        stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-500);
      }
    })().catch(() => undefined);
    return yield* client.initialize(true).pipe(
      Effect.mapError((error) =>
        stderr.trim() === ""
          ? error
          : new CodexError({
              method: error.method,
              message: `${error.message}: ${stderr.trim()}`,
            })
      )
    );
  });

/** The Codex daemon's control socket, which the TUI and SSH projects also use. */
const defaultSocket = join(homedir(), ".codex", "app-server-control", "app-server-control.sock");

const NOT_LISTENING = "no Codex daemon is listening on its control socket";

/**
 * Whether anything listens on the daemon's socket: a missing socket, or one a
 * daemon left behind when it stopped, refuses the connection. Only then is
 * starting the daemon the remedy.
 */
const probeDaemon = (socket: string) =>
  Effect.tryPromise({
    try: async () => {
      const probe = await Bun.connect({ unix: socket, socket: { data: () => undefined } });
      probe.end();
    },
    catch: (cause) => {
      const code = field(cause, "code");
      return new CodexError({
        method: "connect",
        message:
          code === "ENOENT" || code === "ECONNREFUSED"
            ? NOT_LISTENING
            : `the control socket refused a connection (${typeof code === "string" ? code : "unknown error"})`,
      });
    },
  });

/**
 * A connection to the Codex daemon: JSON-RPC over a WebSocket at `/rpc` on its
 * Unix socket, as the TUI connects. The scope closes it, which also drops
 * anything it subscribed to.
 */
const connectDaemon = (socket: string, timeout: Duration.Duration) =>
  Effect.gen(function* () {
    yield* probeDaemon(socket);
    // The scope owns the socket from the moment it exists, so a handshake that
    // never completes can be abandoned at the deadline and still be closed.
    const ws = yield* Effect.acquireRelease(
      Effect.try({
        try: () => new WebSocket(`ws+unix://${socket}:/rpc`),
        catch: (cause) => new CodexError({ method: "connect", message: String(cause) }),
      }),
      (ws, exit) => Effect.sync(() => (Exit.hasInterrupts(exit) ? ws.terminate() : ws.close()))
    );
    // Something listens, so a failure here is the daemon's answer, not its absence.
    yield* Effect.callback<void, CodexError>((resume) => {
      const refused = () =>
        resume(
          Effect.fail(
            new CodexError({ method: "connect", message: "the daemon refused the connection" })
          )
        );
      ws.onopen = () => resume(Effect.void);
      ws.onerror = refused;
      ws.onclose = refused;
    }).pipe(timeLimit("connect", timeout));
    const client = rpc((text) => ws.send(text), timeout);
    ws.onmessage = (event) => client.receive(String(event.data));
    ws.onclose = client.closed;
    const initialized = yield* client.initialize(false);
    return { ...initialized, terminate: () => ws.terminate() };
  });

/**
 * The daemon accepted the resume, reported an active writer or listed the thread.
 * None of these results establishes that a queued item started a turn.
 */
export type Borrowed = "loaded" | "held" | "resident" | "pending" | "full";

/** The machine's Codex daemon, asked to load threads so their queued nudges run. */
export interface Daemon {
  readonly borrow: (threadId: string) => Effect.Effect<Borrowed, CodexError>;
  /** A hint only. The borrow itself must still check the reservation. */
  readonly blocked?: (threadId: string) => "pending" | "full" | undefined;
}

const notListening = (error: CodexError) =>
  error.method === "connect" && error.message === NOT_LISTENING;
const activeWriter = (error: CodexError) => error.message.includes("already has an active writer");
const closing = (error: CodexError) => error.message.includes("is closing");
/** A deadline passed: the daemon, or whatever it waits on, isn't answering. */
const timedOut = (error: CodexError) => error.message.startsWith("no answer within");

/**
 * Starts this machine's Codex daemon, as the TUI does when it finds none:
 * `codex app-server daemon start` runs the managed package, and returns once
 * it is ready, or at once if it is already running.
 */
export const startDaemon = (
  codex: string | undefined,
  timeout: Duration.Duration = START_TIMEOUT
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const method = "app-server daemon start";
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            Bun.spawn([codex ?? defaultCodex(), "app-server", "daemon", "start"], {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "pipe",
            }),
          catch: (cause) => new CodexError({ method, message: String(cause) }),
        }),
        // The daemon runs in a session of its own, so ending this command leaves it running.
        (child) =>
          Effect.promise(async () => {
            if (child.exitCode === null) child.kill("SIGKILL");
            await child.exited;
          })
      );
      const code = yield* Effect.promise(() => child.exited).pipe(timeLimit(method, timeout));
      if (code === 0) return;
      const stderr = yield* Effect.promise(() => new Response(child.stderr).text());
      return yield* new CodexError({
        method,
        message: `exited with ${code}: ${stderr.trim().slice(-300)}`,
      });
    })
  );

const decodeLoaded = Schema.decodeUnknownOption(
  Schema.Struct({
    data: Schema.Array(Schema.String),
    nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  })
);

/** A resident thread may be unloading. Never race its shutdown with another resume. */
const resident = Effect.fn("Codex.resident")(function* (
  client: Effect.Success<ReturnType<typeof connectDaemon>>,
  threadId: string
) {
  const method = "thread/loaded/list";
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const decoded = decodeLoaded(yield* client.request(method, { cursor, limit: QUEUE_PAGE_SIZE }));
    if (Option.isNone(decoded))
      return yield* new CodexError({ method, message: "invalid listing" });
    if (decoded.value.data.includes(threadId)) return true;
    cursor = decoded.value.nextCursor ?? null;
    if (cursor === null) return false;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  return yield* new CodexError({ method, message: "incomplete listing" });
});

/**
 * The delivery deadline cannot cancel daemon work. Give the sent request a
 * short grace, then unsubscribe on its own connection even if its reply was
 * lost. Keep the reservation when neither reply establishes settlement.
 */
export const daemonBorrower = (options: {
  readonly socket: string;
  readonly start: Effect.Effect<void, CodexError>;
  readonly timeout?: Duration.Duration;
  readonly grace?: Duration.Duration;
  readonly startTimeout?: Duration.Duration;
  readonly scope: Scope.Scope;
}): Daemon => {
  const timeout = options.timeout ?? BORROW_TIMEOUT;
  const grace = options.grace ?? RESUME_GRACE;
  const deadline = Duration.sum(timeout, options.startTimeout ?? START_TIMEOUT);
  const pending = new Set<string>();
  const blocked = (threadId: string): "pending" | "full" | undefined => {
    if (pending.has(threadId)) return "pending";
    if (pending.size >= MAX_BORROWS) return "full";
    return undefined;
  };
  const resume = Effect.fn("Codex.resume")(function* (threadId: string, accepted: () => void) {
    if (!threadId.trim())
      return yield* new CodexError({ method: "thread/resume", message: "empty thread id" });
    const progress: RequestProgress = {
      sent: false,
      answered: false,
      accepts: (result) => field(field(result, "thread"), "id") === threadId,
    };
    const abandoned = yield* Deferred.make<void>();
    let cutOff = false;
    const load = Effect.scoped(
      Effect.gen(function* () {
        const daemon = yield* connectDaemon(options.socket, timeout);
        if (yield* resident(daemon, threadId)) return "resident" as const;
        // A reply can still arrive during unsubscribe. Observe it until the socket closes.
        const reply = yield* daemon
          .request(
            "thread/resume",
            {
              threadId,
              excludeTurns: true,
              config: { thread_unload_delay_secs: RELEASE_SECONDS },
            },
            Duration.infinity,
            progress
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const confirmed = yield* Effect.raceFirst(
          Fiber.join(reply).pipe(Effect.as(true)),
          Deferred.await(abandoned).pipe(Effect.andThen(Effect.sleep(grace)), Effect.as(false))
        );
        if (confirmed) accepted();
        const cleanup = yield* daemon
          .request("thread/unsubscribe", { threadId }, Duration.min(timeout, UNSUBSCRIBE_TIMEOUT))
          .pipe(Effect.result);
        // Only an actual removal proves this fresh connection subscribed if we missed the reply.
        const detached =
          cleanup._tag === "Success" && field(cleanup.success, "status") === "unsubscribed";
        // Inspect the transport before terminating it. A refusal can have the
        // same message as a peer close while the socket is still open.
        if (!detached && !daemon.isClosed()) {
          cutOff = !progress.answered;
          daemon.terminate();
        }
        if (!confirmed)
          return yield* new CodexError({
            method: "thread/resume",
            message: "resume still unanswered after the delivery deadline",
          });
        return "loaded" as const;
      })
    );
    const reason = blocked(threadId);
    if (reason !== undefined) return reason;
    pending.add(threadId);
    const fiber = yield* load.pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          // A peer disconnect still ends a borrow. Never turn our own deadline
          // into permission to retry an unanswered load.
          if (cutOff)
            return Effect.logWarning(
              "Codex resume outcome unknown after forced disconnect. Retaining the reservation for this deliverer's lifetime."
            );
          pending.delete(threadId);
          return Effect.void;
        })
      ),
      Effect.forkIn(options.scope, { startImmediately: true })
    );
    return yield* Fiber.join(fiber).pipe(
      Effect.onInterrupt(() =>
        progress.sent ? Deferred.succeed(abandoned, undefined) : Fiber.interrupt(fiber)
      )
    );
  });
  return {
    blocked,
    borrow: (threadId) =>
      Effect.suspend(() => {
        let loaded = false;
        const load = resume(threadId, () => {
          loaded = true;
        });
        const attempt = load.pipe(
          Effect.catchIf(closing, () => Effect.andThen(Effect.sleep(CLOSING_RETRY), load)),
          timeLimit("thread/resume", timeout)
        );
        return attempt.pipe(
          Effect.catchIf(notListening, () => Effect.andThen(options.start, attempt)),
          timeLimit("borrow", deadline),
          // A slow unsubscribe cannot turn a confirmed load into a failed one.
          Effect.catchIf(
            (error) => loaded && timedOut(error),
            () => Effect.succeed("loaded" as const)
          ),
          Effect.catchIf(activeWriter, () => Effect.succeed("held" as const))
        );
      }),
  };
};

/** Keep this first sentence stable: an older nudge may still be waiting across a deploy. */
const nudgeHead = (address: string) => `[agent-bus] New messages for ${JSON.stringify(address)}.`;

/**
 * The turn input that tells a Codex thread it has mail. It carries no text
 * from other sessions (bodies, subjects or sender addresses): a queued item
 * runs as the owner's own input, so their text stays in `bus_read`'s result.
 * The read tool, not each queued turn, describes retry and recovery.
 */
export const formatNudge = (address: string) =>
  `${nudgeHead(address)} Use bus_read unless your task requires keeping mail unread. session=$CODEX_THREAD_ID (shell). Empty or not yours: end this turn quietly.`;

/** An item waiting in a thread's queue: Codex's ids for it, which an edit keeps, and its text. */
export interface Queued {
  readonly id: string | undefined;
  readonly clientUserMessageId: string | undefined;
  readonly text: string;
}

/** A thread's queue: whichever app-server has the thread loaded runs its items as turns, in order. */
export interface Queue {
  /** Each item waiting in the thread's queue. */
  readonly list: (threadId: string) => Effect.Effect<ReadonlyArray<Queued>, CodexError>;
  readonly add: (threadId: string, text: string) => Effect.Effect<Queued, CodexError>;
  /**
   * Removes the item with this id, whatever it holds by then; whether one was
   * there. Codex has no delete that checks the content.
   */
  readonly remove: (threadId: string, id: string) => Effect.Effect<boolean, CodexError>;
  /** Where the thread's rollout, its session file, is, from `thread/read`, which loads nothing. */
  readonly rollout: (threadId: string) => Effect.Effect<Stored, CodexError>;
}
const QueuedItems = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeQueued = Schema.decodeUnknownEffect(QueuedItems);

/** A queued item. Items of shapes this doesn't know read as no text, not as an error. */
const queuedItem = (item: unknown): Queued => {
  const id = field(item, "id");
  const clientUserMessageId = field(item, "clientUserMessageId");
  const input = field(item, "input");
  return {
    id: typeof id === "string" ? id : undefined,
    clientUserMessageId: typeof clientUserMessageId === "string" ? clientUserMessageId : undefined,
    text: Array.isArray(input)
      ? input
          .map((part: unknown) => {
            const text = field(part, "text");
            return typeof text === "string" ? text : "";
          })
          .join("\n")
      : "",
  };
};

/**
 * Thread queues through an app-server of serve's own (`thread/queue/*`, which
 * the protocol marks experimental). Listing, adding, removing and reading load the
 * thread nowhere. Whichever app-server has the thread loaded (the desktop
 * app's, or the daemon's) runs an item at once when the thread is idle and
 * after the current turn when it is busy; a thread nothing has loaded keeps it
 * until a server loads it.
 */
export const appServerQueue = (
  codex: string | undefined,
  timeout: Duration.Duration = QUEUE_TIMEOUT
) =>
  Effect.map(
    appServer(codex, timeout),
    (server): Queue => ({
      // Every page, so a waiting nudge further down is still found.
      list: (threadId) =>
        Effect.gen(function* () {
          const items: Array<Queued> = [];
          const seen = new Set<string>();
          let cursor: string | null = null;
          let pages = 0;
          do {
            if (pages >= MAX_PAGES || (cursor !== null && seen.has(cursor))) {
              return yield* new CodexError({
                method: "thread/queue/list",
                message: `the listing didn't end after ${pages} pages`,
              });
            }
            if (cursor !== null) seen.add(cursor);
            const page: typeof QueuedItems.Type = yield* server
              .request("thread/queue/list", { threadId, limit: QUEUE_PAGE_SIZE, cursor })
              .pipe(Effect.flatMap(decodeQueued));
            pages += 1;
            items.push(...page.data.map(queuedItem));
            cursor = page.nextCursor ?? null;
          } while (cursor !== null);
          return items;
        }).pipe(
          Effect.mapError(
            (cause) => new CodexError({ method: "thread/queue/list", message: cause.message })
          )
        ),
      add: (threadId, text) =>
        server
          .request("thread/queue/add", {
            threadId,
            clientUserMessageId: Bun.randomUUIDv7(),
            input: [{ type: "text", text, text_elements: [] }],
          })
          .pipe(Effect.map((added) => queuedItem(field(added, "queuedSubmission")))),
      remove: (threadId, id) =>
        server
          .request("thread/queue/delete", { threadId, queuedSubmissionId: id })
          .pipe(Effect.map((answer) => field(answer, "deleted") === true)),
      rollout: (threadId) =>
        server.request("thread/read", { threadId }).pipe(
          Effect.map((read): Stored => {
            const thread = field(read, "thread");
            const path = field(thread, "path");
            return {
              path: typeof path === "string" ? path : undefined,
              historyMode: field(thread, "historyMode"),
            };
          })
        ),
    })
  );

/**
 * Codex peers with a thread to wake. The Bus supplies only this installation's
 * joins, whose queues are in the local `~/.codex`.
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

const postedOf = ({ id, clientUserMessageId, text }: Queued): Posted | undefined =>
  id === undefined || clientUserMessageId === undefined
    ? undefined
    : { id, clientUserMessageId, text };

/** What the deliverer has learned about a peer's thread. */
interface Hold {
  /** The join this applies to. */
  readonly joinId: string;
  /**
   * The first join of its run: an ordinary rejoin by the same session
   * continues the run, and carries over what is known about the thread; a
   * replay, a leave or a takeover starts a new one.
   */
  readonly run: string;
  /** The thread takes no direct input (a subagent): never nudge this join. */
  readonly refused: boolean;
  /** Consecutive failures, and when to try again. */
  readonly failures: number;
  readonly until: number;
  /**
   * The unread mail the last attempt covered: a bus nudge waits in the
   * thread's queue, and the daemon has loaded the thread, or another process
   * holds it, or the thread can't be borrowed. That mail is attempted again
   * only on the reconcile schedule, until the owner reads or newer mail arrives.
   */
  readonly covered?: Covered | undefined;
  /** A known queued hint awaiting a borrow check. Its disappearance does not warrant an early repost. */
  readonly queued?:
    | (Covered & { readonly recheckAt: number | undefined; readonly deferred: boolean })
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
  /** Why the log last said this thread can't be borrowed; a different reason is said again. */
  readonly warned?: string | undefined;
  /**
   * The nudge this deliverer last added, as Codex answered the add, kept apart
   * from `covered`: an add that landed is known even if the borrow afterwards
   * failed. Once the mail is read, it is removed if it still waits unchanged.
   * One found waiting isn't recorded, since the owner can queue our text too.
   */
  readonly posted?: Posted | undefined;
}

const runOf = (subscriber: Subscriber) => subscriber.presence.rejoinOf ?? subscriber.joinId;

/** Whether a hold still applies to this subscriber: the same join, or an ordinary rejoin of it. */
const carries = (hold: Hold, subscriber: Subscriber) => hold.run === runOf(subscriber);

/** What the deliverer knows about each peer, by address. */
export type Holds = Map<string, Hold>;

const noDirectInput = (error: CodexError) =>
  error.message.includes("direct app-server input is not allowed");

/**
 * Wake each of this machine's Codex peers that has unread messages, in two
 * acts. Under the address's lock, it posts one fixed nudge to the thread's
 * queue, unless one of ours already waits, and finds the thread's rollout.
 * Then, if the rollout says the thread may be borrowed, it asks the daemon to
 * load the thread, so that whichever process has it runs the nudge as a turn.
 * The messages stay unread until the thread reads them. One waiting nudge also
 * covers newer mail. Once a borrow times out, defer later borrows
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
    openQueue: Effect.Effect<Queue, CodexError, Scope.Scope>,
    daemon: Daemon,
    holds: Holds,
    recentRecipients?: Ledger["Service"]["recentRecipients"]
  ) {
    const bus = yield* Bus;
    let sampled = yield* Clock.monotonicTimeNanos;
    let stalled: CodexError | undefined;
    const targets = (yield* bus.localPeers).filter(hasCodexThread);
    // An ordinary rejoin keeps what was learned, but a subagent refusal and failures belong to the join.
    for (const peer of targets) {
      const hold = holds.get(peer.address);
      if (hold !== undefined && hold.joinId !== peer.joinId && carries(hold, peer)) {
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
    const urgent = new Set<Subscriber>();
    let promoted = false;
    while (remaining.size > 0) {
      // A direct message can arrive just after its peer was visited. At most one extra visit
      // between ordinary visits, even with continuous traffic. Never restart the sweep.
      if (!promoted && recentRecipients !== undefined) {
        const tick = yield* Clock.monotonicTimeNanos;
        if (tick - sampled >= Duration.toNanosUnsafe(POLL_INTERVAL)) {
          sampled = tick;
          const hints = yield* recentRecipients.pipe(
            Effect.timeout(RECIPIENT_HINT_TIMEOUT),
            Effect.orElseSucceed(() => [])
          );
          for (const address of hints) {
            const target = local.get(address);
            if (target !== undefined) urgent.add(target);
          }
        }
      }
      const next: Subscriber | undefined = !promoted ? urgent.values().next().value : undefined;
      promoted = next !== undefined;
      const peer = next ?? remaining.values().next().value;
      if (peer === undefined) break;
      remaining.delete(peer);
      urgent.delete(peer);
      const now = yield* Clock.currentTimeMillis;
      // A hint can revisit a stale discovery after a rejoin. Respect the actual holder's
      // refusal and back-off, allowing removal of an unchanged nudge during back-off.
      const accepts = (candidate: Subscriber) => {
        const prior = holds.get(candidate.address);
        return (
          hasCodexThread(candidate) &&
          (prior === undefined ||
            prior.joinId !== candidate.joinId ||
            (!prior.refused && (prior.until <= now || prior.posted !== undefined)))
        );
      };
      if (!promoted && !accepts(peer)) continue;
      // The bus hands over the subscriber as it is now, under the address's lock;
      // what happens belongs to that subscriber, which may have rejoined since `peer` was read.
      let attempted: Subscriber = peer;
      // Keep the queue observation even if the later rollout lookup or borrow fails.
      let queueObservation: string | undefined;
      const current = () => {
        const hold = holds.get(peer.address);
        return hold !== undefined && carries(hold, attempted) ? hold : undefined;
      };
      /** The hold, if it is for the attempted join itself: a subagent refusal and the back-off belong to the join. */
      const joined = () => {
        const hold = current();
        return hold?.joinId === attempted.joinId ? hold : undefined;
      };
      /** Changes what is known about the attempted subscriber's thread, keeping the rest. */
      const update = (change: Partial<Hold>) => {
        const known = current();
        holds.set(peer.address, {
          joinId: attempted.joinId,
          run: runOf(attempted),
          refused: joined()?.refused ?? false,
          failures: joined()?.failures ?? 0,
          until: joined()?.until ?? 0,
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
      const post = (found: WakePending, coverageSince: CoverageSince) =>
        Effect.gen(function* () {
          const { subscriber } = found;
          attempted = subscriber;
          const threadId = subscriber.presence.codexThreadId;
          if (threadId === undefined) return undefined;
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
          if (early && retry !== undefined) {
            const blocked = daemon.blocked?.(threadId);
            if (stalled !== undefined || blocked !== undefined) {
              update({ queued: { ...retry, deferred: blocked !== "pending" } });
              return undefined;
            }
          }
          const reconciles = again ? covered.reconciles + (early ? 0 : 1) : 0;
          // The app-server is ended before the lock is released, so an add can't land later.
          const queued = yield* Effect.scoped(
            Effect.gen(function* () {
              const queue = yield* openQueue;
              const ours = formatNudge(subscriber.address);
              // Any nudge of ours covers the mail, but only one this deliverer added is ever removed:
              // the owner can queue our text too.
              const waiting = (yield* queue.list(threadId)).some(({ text }) =>
                text.startsWith(nudgeHead(subscriber.address))
              );
              if (!waiting && early) {
                // A client may have taken it during a failed or deferred borrow.
                // Reconcile at the original deadline. This isn't evidence of a read.
                hold({ covered, queued: undefined });
                return undefined;
              }
              if (!waiting) update({ posted: postedOf(yield* queue.add(threadId, ours)) });
              update({
                queued: {
                  coverage,
                  at: early ? covered.at : yield* Clock.currentTimeMillis,
                  recheckAt: early ? retry?.recheckAt : undefined,
                  deferred: false,
                  reconciles,
                },
              });
              const observation = waiting ? "matching nudge listed" : "queue add returned";
              queueObservation = observation;
              return { added: !waiting, observation, stored: yield* queue.rollout(threadId) };
            })
          ).pipe(timeLimit("queue nudge", NUDGE_TIMEOUT));
          if (queued === undefined) return undefined;
          return { threadId, coverage, reconciles, ...queued };
        });
      // Reading the rollout and the borrow run outside the lock: the owner's read needn't wait on them.
      // With the mail read, our nudge would run as an empty turn: remove it if it still waits unchanged.
      const retract = (subscriber: Subscriber) =>
        Effect.gen(function* () {
          attempted = subscriber;
          if (current()?.backlog !== undefined || current()?.queued !== undefined)
            update({ backlog: undefined, queued: undefined });
          const posted = current()?.posted;
          const threadId = subscriber.presence.codexThreadId;
          if (posted === undefined || threadId === undefined) return;
          update({ posted: undefined });
          const outcome = yield* Effect.scoped(
            Effect.gen(function* () {
              const queue = yield* openQueue;
              const item = (yield* queue.list(threadId)).find(({ id }) => id === posted.id);
              if (item === undefined) return "recorded nudge not listed";
              if (
                item.clientUserMessageId !== posted.clientUserMessageId ||
                item.text !== posted.text
              ) {
                return "listed item no longer matched; left unchanged";
              }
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
      const waking = Effect.gen(function* () {
        const posted = yield* bus.deliverWake(peer.address, post, {
          accepts,
          idle: retract,
        });
        if (posted === undefined) return undefined;
        const eligibility = yield* readEligibility(posted.threadId, posted.stored);
        if (!eligibility.eligible) return { ...posted, eligibility, borrowed: undefined };
        const borrowed =
          stalled !== undefined
            ? "skipped"
            : yield* daemon.borrow(posted.threadId).pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    if (timedOut(error)) stalled = error;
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
        return { ...posted, eligibility, borrowed };
      });
      const outcome = yield* Effect.result(waking);

      if (outcome._tag === "Success") {
        const woken = outcome.success;
        if (woken === undefined) continue;
        const at = yield* Clock.currentTimeMillis;
        const ineligible = woken.eligibility.eligible ? undefined : woken.eligibility.reason;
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
      const failures = (joined()?.failures ?? 0) + 1;
      const delay = Duration.min(Duration.times(FIRST_RETRY, 2 ** (failures - 1)), LAST_RETRY);
      // The delay runs from the failure, which may have taken a request timeout to arrive.
      const failedAt = yield* Clock.currentTimeMillis;
      hold({ failures, until: failedAt + Duration.toMillis(delay) });
      const queued = queueObservation === undefined ? "" : `${queueObservation}; `;
      yield* Effect.logWarning(
        `Codex wake step failed for ${peer.address}: ${queued}${error.method}: ${reason}. Next attempt in ${Duration.format(delay)}.`
      );
    }
  },
  Effect.provideService(NativePresenceRead, true)
);

/** One borrower per writer. The queue effect opens a short-lived client on demand. */
export const codexConnections = (codex: string | undefined, scope: Scope.Scope) => ({
  daemon: daemonBorrower({ socket: defaultSocket, start: startDaemon(codex), scope }),
  openQueue: appServerQueue(codex),
});

/** Long-running deliverer: wakes now, then whenever the ledger changes, and on its 15 s tick. */
export const runDeliverer = (codex: string | undefined) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const holds: Holds = new Map();
    const { openQueue, daemon } = codexConnections(codex, yield* Effect.scope);
    const attempt = deliverOnce(openQueue, daemon, holds, ledger.recentRecipients).pipe(
      Effect.provideService(RequestOrigin, "codex_delivery"),
      Effect.catchCause((cause) => Effect.logWarning("Delivery cycle failed", cause))
    );
    yield* attempt;
    yield* ledger.changes.pipe(
      Stream.mapEffect(() => attempt),
      Stream.runDrain
    );
  });
