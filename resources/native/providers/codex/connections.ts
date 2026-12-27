import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { VERSION } from "@agent-bus/protocol/version";
import { Deferred, Duration, Effect, Exit, Fiber, Option, Schema, type Scope } from "effect";
import {
  type Borrowed,
  type CodexConnections,
  CodexError,
  CodexRouteCurrent,
  type Daemon,
  type Queue,
  type Queued,
  RELEASE_SECONDS,
  type ReservedAdd,
  type ReservedQueue,
  timedOut,
  timeLimit,
} from "../../contract.ts";
import { type Admission, makeAdmission } from "./admission.ts";
import { defaultCodex } from "./helper.ts";
import {
  APP_SERVER_EXIT_GRACE,
  BORROW_TIMEOUT,
  CLOSING_RETRY,
  MAX_BORROWS,
  MAX_PAGES,
  QUEUE_PAGE_SIZE,
  QUEUE_TIMEOUT,
  RESUME_GRACE,
  START_TIMEOUT,
  UNSUBSCRIBE_TIMEOUT,
} from "./limits.ts";
import { readCompatibility } from "./rollout.ts";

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

// Resolve aliases such as /tmp and /private/tmp, without accepting a missing home.
const canonicalHome = (value: unknown) => {
  if (typeof value !== "string" || !isAbsolute(value)) return undefined;
  try {
    return realpathSync.native(value);
  } catch {
    return undefined;
  }
};

type Resolve = (reply?: {
  readonly result?: unknown;
  readonly error?: { readonly message: string };
}) => void;

/** A transport close cannot tell us whether a sent request ran. */
interface RequestProgress {
  sent: boolean;
  answered: boolean;
  readonly accepts: (result: unknown) => boolean;
  readonly reservation?: ReservedAdd;
}

/**
 * JSON-RPC over a connection that carries one message per `write`. The
 * transport passes each incoming message to `receive`, and calls `closed` when
 * it ends, which fails every request still waiting.
 */
const rpc = (
  write: (text: string) => void,
  timeout: Duration.Duration,
  gate: Admission,
  current: () => boolean
) => {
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
      // An earlier list or residency check can race close. Handback must still run.
      if (method !== "thread/unsubscribe" && (gate.admission.isClosed() || !current())) {
        resume(Effect.fail(gate.refused));
        return;
      }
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
        if (progress?.reservation && !progress.reservation.admit()) {
          pending.delete(id);
          resume(Effect.fail(gate.refused));
          return;
        }
        write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        if (progress) progress.sent = true;
      } catch (cause) {
        pending.delete(id);
        resume(Effect.fail(new CodexError({ method, message: String(cause) })));
      }
      return Effect.sync(() => pending.delete(id));
    }).pipe(timeLimit(method, limit));

  /** Opens the session, with the experimental methods (`thread/queue/*`) unlocked when asked. */
  const initialize = (experimentalApi: boolean, home: string) =>
    Effect.gen(function* () {
      const reply = yield* request("initialize", {
        clientInfo: { name: "agent-bus", title: "agent-bus", version: VERSION },
        capabilities: experimentalApi ? { experimentalApi } : null,
      });
      if (canonicalHome(field(reply, "codexHome")) !== home)
        return yield* new CodexError({
          method: "initialize",
          message: "could not verify the Codex home",
        });
      if (!current()) return yield* gate.refused;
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
const appServer = (
  codex: string | undefined,
  home: string,
  timeout: Duration.Duration,
  gate: Admission
) =>
  Effect.gen(function* () {
    const current = yield* CodexRouteCurrent;
    if (!current()) return yield* gate.refused;
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          // The queue needs no plugins; a startup marketplace lookup can outlive this child.
          Bun.spawn([codex ?? defaultCodex(), "app-server", "--disable", "plugins"], {
            env: { ...process.env, CODEX_HOME: home },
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
    const client = rpc(
      (text) => {
        child.stdin.write(`${text}\n`);
        // A process that has gone can reject the flush later; its requests fail as closed.
        const flushed = child.stdin.flush();
        if (flushed instanceof Promise) flushed.catch(() => undefined);
      },
      timeout,
      gate,
      current
    );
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
    return yield* client.initialize(true, home).pipe(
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
const connectDaemon = (socket: string, home: string, timeout: Duration.Duration, gate: Admission) =>
  Effect.gen(function* () {
    const current = yield* CodexRouteCurrent;
    if (!current()) return yield* gate.refused;
    yield* probeDaemon(socket);
    if (!current()) return yield* gate.refused;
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
    const client = rpc((text) => ws.send(text), timeout, gate, current);
    ws.onmessage = (event) => client.receive(String(event.data));
    ws.onclose = client.closed;
    const initialized = yield* client.initialize(false, home);
    return { ...initialized, terminate: () => ws.terminate() };
  });

const notListening = (error: CodexError) =>
  error.method === "connect" && error.message === NOT_LISTENING;
const activeWriter = (error: CodexError) => error.message.includes("already has an active writer");
const closing = (error: CodexError) => error.message.includes("is closing");
/**
 * Starts this machine's Codex daemon, as the TUI does when it finds none:
 * `codex app-server daemon start` runs the managed package, and returns once
 * it is ready, or at once if it is already running.
 */
export const startDaemon = (
  codex: string | undefined,
  home: string,
  timeout: Duration.Duration = START_TIMEOUT
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const method = "app-server daemon start";
      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            Bun.spawn([codex ?? defaultCodex(), "app-server", "daemon", "start"], {
              env: { ...process.env, CODEX_HOME: home },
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
  readonly home: string;
  readonly socket: string;
  readonly start: Effect.Effect<void, CodexError>;
  readonly timeout?: Duration.Duration;
  readonly grace?: Duration.Duration;
  readonly startTimeout?: Duration.Duration;
  readonly scope: Scope.Scope;
  readonly gate?: Admission;
}): Daemon => {
  const gate = options.gate ?? makeAdmission();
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
        const daemon = yield* connectDaemon(options.socket, options.home, timeout, gate);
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
    if (gate.admission.isClosed()) return yield* gate.refused;
    pending.add(threadId);
    // The joining caller may be interrupted after send. Count the scoped load
    // independently, through unsubscribe and connection cleanup.
    const fiber = yield* load.pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          if (progress.sent && !progress.answered) gate.unanswered.resumes++;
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
      gate.use,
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
          Effect.catchIf(notListening, () =>
            CodexRouteCurrent.use((current) =>
              current()
                ? Effect.andThen(gate.use(options.start), attempt)
                : Effect.fail(gate.refused)
            )
          ),
          timeLimit("borrow", deadline),
          // A slow unsubscribe cannot turn a confirmed load into a failed one.
          Effect.catchIf(
            (error) => loaded && timedOut(error),
            () => Effect.succeed("loaded" as const)
          ),
          Effect.catchIf(activeWriter, () => Effect.succeed("held" as const)),
          gate.use
        );
      }),
  };
};

const QueuedItems = Schema.Struct({
  data: Schema.Array(Schema.Unknown),
  nextCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const decodeQueued = Schema.decodeUnknownEffect(QueuedItems);

/** The same input shape appears on queued submissions and user messages. */
export const codexInput = (input: unknown, metadata?: unknown) => {
  // Prefix matching uses visible text. Cleanup also needs the original input shape.
  const part: unknown = Array.isArray(input) && input.length === 1 ? input[0] : undefined;
  const elements = field(part, "text_elements");
  return {
    plainText:
      field(part, "type") === "text" &&
      typeof field(part, "text") === "string" &&
      Array.isArray(elements) &&
      elements.length === 0 &&
      (metadata === undefined || metadata === null),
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

/** A queued item. Items of shapes this doesn't know read as no text, not as an error. */
export const queuedItem = (item: unknown): Queued => {
  const id = field(item, "id");
  const clientUserMessageId = field(item, "clientUserMessageId");
  return {
    id: typeof id === "string" ? id : undefined,
    clientUserMessageId: typeof clientUserMessageId === "string" ? clientUserMessageId : undefined,
    ...codexInput(field(item, "input"), field(item, "responsesapiClientMetadata")),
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
  home: string,
  timeout: Duration.Duration = QUEUE_TIMEOUT,
  gate = makeAdmission()
) =>
  Effect.map(Effect.andThen(gate.acquire, appServer(codex, home, timeout, gate)), (server) => {
    const add = (
      threadId: string,
      text: string,
      onUnanswered?: (id: string) => void,
      reservation?: ReservedAdd
    ) =>
      Effect.suspend(() => {
        const clientUserMessageId = reservation?.clientUserMessageId ?? Bun.randomUUIDv7();
        const progress: RequestProgress = {
          sent: false,
          answered: false,
          ...(reservation && { reservation }),
          accepts: (result) => {
            const item = queuedItem(field(result, "queuedSubmission"));
            return (
              item.id !== undefined &&
              item.id.trim() !== "" &&
              item.clientUserMessageId === clientUserMessageId &&
              item.plainText &&
              item.text === text
            );
          },
        };
        return server
          .request(
            "thread/queue/add",
            {
              threadId,
              clientUserMessageId,
              input: [{ type: "text", text, text_elements: [] }],
            },
            timeout,
            progress
          )
          .pipe(
            Effect.map((added) => queuedItem(field(added, "queuedSubmission"))),
            Effect.ensuring(
              Effect.sync(() => {
                if (!progress.sent || progress.answered) return;
                gate.unanswered.adds++;
                onUnanswered?.(clientUserMessageId);
              })
            )
          );
      });
    return {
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
      add: (threadId, text, onUnanswered?: (id: string) => void) =>
        add(threadId, text, onUnanswered),
      addReserved: (threadId, text, reservation) => add(threadId, text, undefined, reservation),
      remove: (threadId, id) =>
        Effect.suspend(() => {
          const progress: RequestProgress = {
            sent: false,
            answered: false,
            accepts: (result) => typeof field(result, "deleted") === "boolean",
          };
          return server
            .request("thread/queue/delete", { threadId, queuedSubmissionId: id }, timeout, progress)
            .pipe(
              Effect.map((answer) => field(answer, "deleted") === true),
              Effect.ensuring(
                Effect.sync(() => {
                  if (progress.sent && !progress.answered) gate.unanswered.removals++;
                })
              )
            );
        }),
      rollout: (threadId) =>
        server.request("thread/read", { threadId }).pipe(
          Effect.map((read) => {
            const thread = field(read, "thread");
            const path = field(thread, "path");
            const stored = {
              path: typeof path === "string" ? path : undefined,
              historyMode: field(thread, "historyMode"),
            };
            // Helper qualification checks the locator. The service sees only the
            // deferred check bound to this thread and this queue lookup.
            return {
              ...stored,
              inspect: gate.use(
                CodexRouteCurrent.use((current) =>
                  current() ? readCompatibility(threadId, stored) : Effect.fail(gate.refused)
                )
              ),
            };
          })
        ),
    } satisfies Queue & ReservedQueue;
  });

/** One borrower per writer. The queue effect opens a short-lived client on demand. */
export const codexConnections = (
  codex: string | undefined,
  scope: Scope.Scope
): CodexConnections => {
  const home = canonicalHome(join(homedir(), ".codex"));
  const configured = process.env.CODEX_HOME;
  if (!home || (configured !== undefined && canonicalHome(configured) !== home)) {
    // Refuse only native wakes. Starting the writer and reading mail do not require Codex.
    const failure = Effect.fail(
      new CodexError({ method: "connect", message: "cannot verify CODEX_HOME as ~/.codex" })
    );
    return { openQueue: failure, daemon: { borrow: () => failure } };
  }
  const socket = join(home, "app-server-control", "app-server-control.sock");
  const gate = makeAdmission();
  return {
    admission: gate.admission,
    daemon: daemonBorrower({ home, socket, start: startDaemon(codex, home), scope, gate }),
    openQueue: appServerQueue(codex, home, QUEUE_TIMEOUT, gate),
  };
};
