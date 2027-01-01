import { closeSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { VERSION } from "@agent-bus/protocol/version";
import { Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Schema, Scope } from "effect";
import {
  type Borrowed,
  type CodexConnections,
  CodexError,
  CodexRouteCurrent,
  type CodexTurn,
  type Daemon,
  type DaemonIssue,
  type FixedInspection,
  type HomeActivity,
  helperDeferred,
  NOT_LISTENING,
  notListening,
  type OrdinaryStore,
  type Queue,
  type Queued,
  RELEASE_SECONDS,
  type ReservedAdd,
  type ReservedQueue,
  type SwitchStore,
  timedOut,
  timeLimit,
} from "../../contract.ts";
import { type Admission, makeAdmission } from "./admission.ts";
import { desktopHistory } from "./desktop-history.ts";
import { defaultCodex } from "./helper.ts";
import { type HelperGate, helperAdmissions } from "./helper-admission.ts";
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
import {
  checkStatus,
  compareOwner,
  desktopHolder,
  OWNER_CLEANUP_MS,
  type OwnerCheck,
  ownerUnavailable,
  type StatusCheck,
  statusUnavailable,
} from "./owner.ts";
import { readCompatibility } from "./rollout.ts";

// Keep accepting message-only errors. Only a matching code and message can label a refusal.
const ReplyError = Schema.Struct({
  message: Schema.String,
  code: Schema.optionalKey(Schema.Unknown),
});
const Reply = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.Number,
    // Requests from the app-server carry their own ids; they are not replies.
    method: Schema.optionalKey(Schema.Unknown),
    result: Schema.optionalKey(Schema.Unknown),
    error: Schema.optionalKey(ReplyError),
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

// Entering the scope counts work through cleanup. The home or this route may
// close before acquisition runs, so check in the same callback as the action.
const whileAdmitted = <A>(
  method: string,
  gate: Admission,
  current: () => boolean,
  action: () => A
) =>
  Effect.try({
    try: () => {
      if (!current() || gate.admission.isClosed()) throw gate.refused;
      return action();
    },
    catch: (cause) => {
      if (cause === gate.refused) return gate.refused;
      if (cause === helperDeferred) return helperDeferred;
      return new CodexError({ method, message: String(cause) });
    },
  });

type Resolve = (reply?: {
  readonly result?: unknown;
  readonly error?: typeof ReplyError.Type;
}) => void;

function queueRefusal(params: unknown, { code, message }: typeof ReplyError.Type) {
  const thread = field(params, "threadId");
  if (typeof thread !== "string" || !thread.trim()) return;
  if (
    code === -32600 &&
    message ===
      `session ${thread} is archived. Run \`codex unarchive ${thread}\` to unarchive it first.`
  )
    return "archived";
  if (
    code === -32603 &&
    message ===
      `failed to read thread: invalid thread-store request: no rollout found for thread id ${thread}`
  )
    return "no_rollout";
}

/** A transport close cannot tell us whether a sent request ran. */
interface RequestProgress {
  sent: boolean;
  answered: boolean;
  readonly accepts: (result: unknown) => boolean;
  /** Journal a matching reply before resuming an interruptible caller. */
  readonly onSuccess?: (result: unknown) => boolean | void;
  readonly onRefusal?: () => boolean;
  readonly reserve?: () => boolean;
  readonly reservation?: ReservedAdd;
  admit?: () => boolean;
  /** Last synchronous check on the owner observation or connection before writing. */
  ownerCurrent?: () => boolean;
  /** A list may finish after the deadline, before the timeout fiber runs. */
  readonly expired?: () => boolean;
  readonly onIssued?: () => void;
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
  const ended = Deferred.makeUnsafe<void>();
  const isClosed = () => Deferred.isDoneUnsafe(ended);

  const receive = (text: string) => {
    const reply = decodeReply(text);
    if (Option.isNone(reply) || reply.value.method !== undefined) return;
    if ((reply.value.result === undefined) === (reply.value.error === undefined)) return;
    pending.get(reply.value.id)?.(reply.value);
  };
  const closed = () => {
    Deferred.doneUnsafe(ended, Effect.void);
    for (const resolve of pending.values()) resolve();
    pending.clear();
  };

  const request = (method: string, params: unknown, limit = timeout, progress?: RequestProgress) =>
    Effect.callback<unknown, CodexError>((resume) => {
      // An earlier list or residency check can race close. Handback must still run.
      if (method !== "thread/unsubscribe" && (gate.admission.isClosed() || !current())) {
        resume(Effect.fail(progress?.ownerCurrent ? ownerUnavailable() : gate.refused));
        return;
      }
      if (isClosed()) {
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
          if (reply.error === undefined && !progress.accepts(reply.result)) {
            // An explicit but contradictory add receipt cannot later be treated
            // as silence. Keep the reservation and stop processing this RPC.
            if (
              gate.enrolled &&
              method === "thread/queue/add" &&
              field(reply.result, "queuedSubmission") !== undefined
            ) {
              gate.record((activity) => activity.hazard?.("conflict"));
              pending.delete(id);
              resume(Effect.fail(gate.refused));
            }
            return;
          }
          const recorded =
            reply.error === undefined ? progress.onSuccess?.(reply.result) : progress.onRefusal?.();
          if (recorded === false) {
            pending.delete(id);
            resume(Effect.fail(gate.refused));
            return;
          }
          progress.answered = true;
        }
        pending.delete(id);
        if (reply.error === undefined) return resume(Effect.succeed(reply.result));
        const failure = Effect.fail(new CodexError({ method, message: reply.error.message }));
        const reason = method === "thread/queue/list" && queueRefusal(params, reply.error);
        // Run on the waiting fiber, inside listPages, before list can remap a thread/read failure.
        resume(
          reason
            ? Effect.andThen(Effect.annotateCurrentSpan("codex.queue.refusal", reason), failure)
            : failure
        );
      });
      try {
        const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params });
        if (progress?.ownerCurrent && !progress.ownerCurrent()) {
          pending.delete(id);
          resume(Effect.fail(ownerUnavailable()));
          return;
        }
        if (progress?.expired?.()) {
          pending.delete(id);
          resume(
            Effect.fail(new CodexError({ method, message: "posting deadline expired before send" }))
          );
          return;
        }
        if (
          (progress?.reservation && !progress.reservation.admit()) ||
          progress?.reserve?.() === false
        ) {
          pending.delete(id);
          resume(Effect.fail(gate.refused));
          return;
        }
        // Persisting the reservation can consume the remaining dispatch budget.
        if (
          gate.enrolled &&
          progress?.reserve &&
          (gate.admission.isClosed() ||
            !current() ||
            progress.ownerCurrent?.() === false ||
            progress.expired?.())
        ) {
          progress.onRefusal?.();
          pending.delete(id);
          resume(Effect.fail(gate.refused));
          return;
        }
        if (progress?.admit && !progress.admit()) {
          progress.onRefusal?.();
          pending.delete(id);
          resume(Effect.fail(gate.refused));
          return;
        }
        // A synchronous write error can follow a partial send.
        if (progress && (gate.enrolled || progress.admit)) progress.sent = true;
        write(frame);
        if (progress) {
          progress.sent = true;
          progress.onIssued?.();
        }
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
      yield* whileAdmitted("initialized", gate, current, () =>
        write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }))
      );
      return { request, isClosed, disconnected: Deferred.await(ended) };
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
  gate: Admission,
  probe?: {
    readonly fd: number;
    readonly lifetime?: number | undefined;
    clean: boolean;
    readonly verify: () => boolean;
  }
) =>
  Effect.gen(function* () {
    const current = yield* CodexRouteCurrent;
    const child = yield* Effect.acquireRelease(
      whileAdmitted("app-server", gate, current, () => {
        const executable = codex ?? defaultCodex();
        // A recovery reader inherits the caller's exclusive open. Only the
        // normal launch owns a fresh shared open and can close its own copy.
        const shared = probe ? undefined : gate.shared?.();
        let lifetime: number | undefined;
        try {
          const fd = probe?.fd ?? shared;
          if ((probe || gate.shared) && (fd === undefined || !Number.isSafeInteger(fd) || fd < 0))
            throw gate.refused;
          if (gate.helper) {
            lifetime = gate.helper();
            if (lifetime === undefined) throw helperDeferred;
          }
          const inherited = probe?.lifetime ?? lifetime;
          if (!(probe ? probe.verify() : gate.verifyHelper(codex))) throw gate.refused;
          if (gate.admission.isClosed() || !current()) throw gate.refused;
          // The queue needs no plugins; a startup marketplace lookup can outlive this child.
          return Bun.spawn([executable, "app-server", "--disable", "plugins"], {
            env: { ...process.env, CODEX_HOME: home },
            stdio: [
              "pipe",
              "pipe",
              "pipe",
              ...(fd === undefined ? [] : [fd]),
              ...(inherited === undefined ? [] : [inherited]),
            ],
          });
        } finally {
          if (lifetime !== undefined) closeSync(lifetime);
          if (shared !== undefined) closeSync(shared);
        }
      }),
      (child) =>
        Effect.promise(async () => {
          try {
            child.stdin.end();
          } catch {
            // Already gone.
          }
          // It exits when its input ends; one that doesn't is killed.
          let confirmed = false;
          try {
            const exited = await Promise.race([
              child.exited.then(() => true),
              Bun.sleep(Duration.toMillis(APP_SERVER_EXIT_GRACE)),
            ]);
            if (exited !== true) child.kill("SIGKILL");
            const code = await child.exited;
            confirmed = exited === true && child.signalCode === null;
            if (probe) probe.clean = confirmed && code === 0;
          } finally {
            if (!confirmed) gate.uncertainHelper();
          }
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

/**
 * Whether anything listens on the daemon's socket: a missing socket, or one a
 * daemon left behind when it stopped, refuses the connection. Only then is
 * starting the daemon the remedy.
 */
const probeDaemon = (socket: string, gate: Admission, current: () => boolean) =>
  Effect.tryPromise({
    try: async () => {
      if (!current() || gate.admission.isClosed()) throw gate.refused;
      const probe = await Bun.connect({ unix: socket, socket: { data: () => undefined } });
      probe.end();
    },
    catch: (cause) => {
      if (cause === gate.refused) return gate.refused;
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
const connectDaemon = (
  socket: string,
  home: string,
  timeout: Duration.Duration,
  gate: Admission,
  guarded = false
) =>
  Effect.gen(function* () {
    const current = yield* CodexRouteCurrent;
    if (!guarded) yield* probeDaemon(socket, gate, current);
    // The scope owns the socket from the moment it exists, so a handshake that
    // never completes can be abandoned at the deadline and still be closed.
    const ws = yield* Effect.acquireRelease(
      whileAdmitted("connect", gate, current, () => new WebSocket(`ws+unix://${socket}:/rpc`)),
      (ws, exit) =>
        Effect.sync(() => (guarded || Exit.hasInterrupts(exit) ? ws.terminate() : ws.close()))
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
    const initialized = yield* client.initialize(guarded, home);
    return {
      ...initialized,
      terminate: () => ws.terminate(),
      connected: () => ws.readyState === WebSocket.OPEN && !initialized.isClosed() && current(),
    };
  });

const activeWriter = (error: CodexError) => error.message.includes("already has an active writer");
const closing = (error: CodexError) => error.message.includes("is closing");
type Permission = ReturnType<DaemonIssue>;

/** The native operation owns its reply and cleanup. Start retiring its permission
 * at issue, and join retirement at scope exit so a retry sees the new predecessor. */
const issueOnce = <A>(operation: Effect.Effect<A, CodexError, Scope.Scope>) =>
  Effect.gen(function* () {
    const issued = yield* Deferred.make<A, CodexError>();
    yield* operation.pipe(
      Deferred.into(issued),
      Effect.scoped,
      Effect.forkScoped({ startImmediately: true })
    );
    return yield* Deferred.await(issued);
  });

/**
 * Starts this machine's Codex daemon, as the TUI does when it finds none:
 * `codex app-server daemon start` runs the managed package, and returns once
 * it is ready, or at once if it is already running.
 */
export const startDaemon = (
  codex: string | undefined,
  home: string,
  timeout: Duration.Duration = START_TIMEOUT,
  gate = makeAdmission(),
  permission?: Permission
) =>
  Effect.scoped(
    Effect.gen(function* () {
      // A daemon outlives the command. Only the enrollment owner may start one.
      if (gate.enrolled || Boolean(gate.ordinary) !== Boolean(permission))
        return yield* gate.refused;
      const method = "app-server daemon start";
      const current = yield* CodexRouteCurrent;
      const spawn = (admit?: () => boolean) =>
        Effect.acquireRelease(
          whileAdmitted(method, gate, current, () => {
            const executable = codex ?? defaultCodex();
            if (
              admit &&
              (!gate.verifyHelper(codex) || !current() || gate.admission.isClosed() || !admit())
            )
              throw gate.refused;
            return Bun.spawn([executable, "app-server", "daemon", "start"], {
              env: { ...process.env, CODEX_HOME: home },
              stdin: "ignore",
              stdout: "ignore",
              stderr: "pipe",
            });
          }),
          // The daemon runs in a session of its own, so ending this command leaves it running.
          (child) =>
            Effect.promise(async () => {
              if (child.exitCode === null) child.kill("SIGKILL");
              await child.exited;
            })
        );
      const lifetime = yield* Effect.scope;
      const child = permission
        ? yield* issueOnce(
            Effect.flatMap(permission, (admit) => Scope.provide(spawn(admit), lifetime))
          )
        : yield* spawn();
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

/** Compare the actual peer, retaining that connection through dispatch. A matching
 * process cannot establish who will consume a shared queued item after handoff. */
function checkedPeer(
  owner: OwnerCheck,
  socket: string,
  home: string,
  gate: Admission,
  timeout: Duration.Duration,
  threadId: string,
  action: "add" | "resume",
  deadlineNanos?: bigint
) {
  return Effect.clockWith((clock) => {
    const now = clock.monotonicTimeNanosUnsafe();
    const limit = now + Duration.toNanosUnsafe(Duration.min(timeout, Duration.seconds(2)));
    const expires = deadlineNanos !== undefined && deadlineNanos < limit ? deadlineNanos : limit;
    const stopAt = expires - BigInt(OWNER_CLEANUP_MS) * 1_000_000n;
    if (stopAt <= now) return Effect.fail(ownerUnavailable());
    // A delayed reply can run before the timeout callback. Check the original
    // expiry again synchronously when dispatching the add or resume.
    return Effect.gen(function* () {
      const peer = yield* connectDaemon(socket, home, timeout, gate, true);
      const loaded = action === "resume" && (yield* resident(peer, threadId));
      const diagnostic = peer
        .request("server/diagnostics", {})
        .pipe(Effect.map((result) => field(field(result, "process"), "id")));
      const current = (deadline = expires) =>
        peer.connected() &&
        !gate.admission.isClosed() &&
        clock.monotonicTimeNanosUnsafe() < deadline;
      const pid = yield* diagnostic;
      if (
        typeof pid !== "number" ||
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        pid > 2147483647 ||
        !current(stopAt)
      )
        return yield* ownerUnavailable();
      // Each comparison owns one durable count. A clean reap can retire only
      // its own count, even if a sibling comparison is still running.
      let counted = false;
      let uncertain = false;
      const holder = yield* Effect.raceFirst(
        peer.disconnected.pipe(Effect.andThen(Effect.fail(ownerUnavailable()))),
        compareOwner(
          owner,
          threadId,
          pid,
          () => Number((expires - clock.monotonicTimeNanosUnsafe()) / 1_000_000n),
          () => {
            if (!current(stopAt)) return false;
            counted = gate.record((activity) => activity.beginCompare?.());
            return counted && current(stopAt);
          },
          () => {
            uncertain = true;
            gate.uncertainHelper();
          }
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (counted && !uncertain) gate.record((activity) => activity.endCompare?.());
            })
          )
        )
      );
      if (action === "resume" && loaded !== (holder === "same")) return yield* ownerUnavailable();
      if (!current() || (yield* diagnostic) !== pid || !current()) return yield* ownerUnavailable();
      return { peer, loaded, current };
    }).pipe(
      // Reserve time for killing and reaping the local process on a missed deadline.
      Effect.timeoutOrElse({
        duration: Duration.nanos(stopAt - now),
        orElse: () => Effect.fail(ownerUnavailable()),
      }),
      Effect.mapError((error) => (error.method === "compare-owner" ? error : ownerUnavailable()))
    );
  });
}

function statusOutcome(exit: Exit.Exit<void, CodexError>) {
  if (Exit.isSuccess(exit)) return "ok";
  if (Exit.hasInterrupts(exit)) return "interrupted";
  return Option.exists(Exit.findErrorOption(exit), timedOut) ? "timeout" : "error";
}

/** The manager check and cleanup share the original dispatch deadline. Keep the
 * synchronous guard for late replies that beat the timeout callback. */
const checkDispatch = Effect.fnUntraced(function* (
  owner: StatusCheck,
  gate: Admission,
  action: "add" | "start" | "resume",
  deadlineNanos?: bigint,
  desktop?: { readonly thread: string; readonly home: string }
) {
  const clock = yield* Clock.Clock;
  const current = yield* CodexRouteCurrent;
  const limit = clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(Duration.seconds(2));
  const expires = deadlineNanos !== undefined && deadlineNanos < limit ? deadlineNanos : limit;
  const remaining = () => Number((expires - clock.monotonicTimeNanosUnsafe()) / 1_000_000n);
  const valid = () =>
    current() &&
    !gate.admission.isClosed() &&
    owner.current?.() !== false &&
    clock.monotonicTimeNanosUnsafe() < expires;
  const mayStart = () => valid() && remaining() > OWNER_CLEANUP_MS;
  const budget = remaining() - OWNER_CLEANUP_MS;
  const refused = desktop ? gate.refused : statusUnavailable();
  if (budget <= 0) return yield* refused;
  if (desktop) {
    yield* desktopHolder(owner, desktop.thread, desktop.home, remaining, mayStart).pipe(
      timeLimit("desktop-holder", Duration.millis(budget))
    );
  } else {
    yield* Effect.useSpan(
      "Codex.status",
      { attributes: { "codex.status.action": action } },
      (span) => {
        const events = new Map<string, bigint>();
        return checkStatus(owner, remaining, mayStart, (event) => {
          // TERM and reader cancellation can themselves cause exit and EOF.
          if (!events.has("release") || event === "released")
            events.set(event, clock.currentTimeNanosUnsafe());
        }).pipe(
          timeLimit("status", Duration.millis(budget)),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              for (const [event, time] of events) span.event(`Codex.status.${event}`, time);
              span.attribute("codex.status.outcome", statusOutcome(exit));
            })
          )
        );
      }
    );
  }
  if (!valid()) return yield* refused;
  return valid;
});

/**
 * The delivery deadline cannot cancel daemon work. Give the sent request a
 * short grace, then unsubscribe on its own connection even if its reply was
 * lost. A locally abandoned resume stays blocked for this thread, even when
 * a later successful borrow restores capacity for a different thread.
 */
export const daemonBorrower = (options: {
  readonly home: string;
  readonly socket: string;
  readonly start:
    | Effect.Effect<void, CodexError>
    | ((permission: Permission) => Effect.Effect<void, CodexError>);
  readonly timeout?: Duration.Duration;
  readonly grace?: Duration.Duration;
  readonly startTimeout?: Duration.Duration;
  readonly scope: Scope.Scope;
  readonly gate?: Admission;
  readonly owner?: OwnerCheck;
  readonly status?: StatusCheck;
}): Daemon => {
  const gate = options.gate ?? makeAdmission();
  const timeout = options.timeout ?? BORROW_TIMEOUT;
  const grace = options.grace ?? RESUME_GRACE;
  const deadline = Duration.sum(timeout, options.startTimeout ?? START_TIMEOUT);
  const pending = new Set<string>();
  // Every local cutoff stays in pending. Only ordinary delivery can recover a
  // slot, and only after a later load and handback on the same connection.
  let cutoffs = 0;
  let restored = 0;
  const blocked = (threadId: string): "pending" | "full" | undefined => {
    if (pending.has(threadId)) return "pending";
    if (pending.size - restored >= MAX_BORROWS) return "full";
    return undefined;
  };
  const permission = (
    action: "start" | "resume",
    issue: DaemonIssue | undefined,
    threadId: string,
    deadlineNanos: bigint | undefined
  ): Permission =>
    Effect.clockWith((clock) => {
      const store = gate.ordinary;
      const valid = () =>
        deadlineNanos !== undefined && clock.monotonicTimeNanosUnsafe() < deadlineNanos;
      if (
        !store ||
        options.home !== store.defaultHome ||
        !issue ||
        deadlineNanos === undefined ||
        !valid()
      )
        return Effect.fail(gate.refused);
      return Effect.map(
        issue(action, deadlineNanos, store, threadId),
        (admit) => () => valid() && admit()
      );
    });
  type Attempt = { sent: boolean; loaded: boolean; refusal?: CodexError };
  const resume = Effect.fn("Codex.resume")(function* (
    threadId: string,
    attempt: Attempt,
    issue: DaemonIssue | undefined,
    deadlineNanos?: bigint
  ) {
    attempt.sent = false;
    if (!threadId.trim())
      return yield* new CodexError({ method: "thread/resume", message: "empty thread id" });
    let subscribed = false;
    let cutoffsAtSend = 0;
    let handedBack = false;
    const issued = Deferred.makeUnsafe<void>();
    const progress: RequestProgress = {
      sent: false,
      answered: false,
      onIssued: () => {
        attempt.sent = true;
        cutoffsAtSend = cutoffs;
        Deferred.doneUnsafe(issued, Effect.void);
      },
      reserve: () => gate.record((activity) => activity.hazard?.("resume")),
      accepts: (result) => field(field(result, "thread"), "id") === threadId,
      onSuccess: () => {
        subscribed = true;
      },
    };
    const abandoned = yield* Deferred.make<void>();
    let cutOff = false;
    const load = Effect.scoped(
      Effect.gen(function* () {
        const checked = options.owner
          ? yield* checkedPeer(
              options.owner,
              options.socket,
              options.home,
              gate,
              timeout,
              threadId,
              "resume",
              deadlineNanos
            )
          : undefined;
        const daemon =
          checked?.peer ?? (yield* connectDaemon(options.socket, options.home, timeout, gate));
        if (checked ? checked.loaded : yield* resident(daemon, threadId))
          return "resident" as const;
        if (checked) progress.ownerCurrent = checked.current;
        if (options.status)
          progress.ownerCurrent = yield* checkDispatch(
            options.status,
            gate,
            "resume",
            deadlineNanos
          );
        // A reply can still arrive during unsubscribe. Observe it until the socket closes.
        const request = daemon.request(
          "thread/resume",
          {
            threadId,
            excludeTurns: true,
            config: { thread_unload_delay_secs: RELEASE_SECONDS },
          },
          Duration.infinity,
          progress
        );
        const lifetime = yield* Effect.scope;
        const reply = gate.ordinary
          ? yield* issueOnce(
              Effect.gen(function* () {
                progress.admit = yield* permission("resume", issue, threadId, deadlineNanos);
                // A refusal before write also ends permission. Keep listening for a
                // late reply on the connection's lifetime after the send returns.
                const fiber = yield* request.pipe(
                  Effect.ensuring(Deferred.succeed(issued, undefined)),
                  Effect.forkIn(lifetime, { startImmediately: true })
                );
                yield* Deferred.await(issued);
                return fiber;
              })
            )
          : yield* request.pipe(Effect.forkScoped({ startImmediately: true }));
        const confirmed = yield* Effect.raceFirst(
          Fiber.join(reply).pipe(Effect.as(true)),
          Deferred.await(abandoned).pipe(Effect.andThen(Effect.sleep(grace)), Effect.as(false))
        );
        if (confirmed) attempt.loaded = true;
        const cleanup = yield* daemon
          .request("thread/unsubscribe", { threadId }, Duration.min(timeout, UNSUBSCRIBE_TIMEOUT))
          .pipe(Effect.result);
        // Only an actual removal proves this fresh connection subscribed if we missed the reply.
        const detached =
          cleanup._tag === "Success" && field(cleanup.success, "status") === "unsubscribed";
        if (detached) subscribed = false;
        handedBack = confirmed && detached;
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
          if (progress.sent && (!progress.answered || (gate.enrolled && subscribed)))
            gate.unanswered.resumes++;
          // A peer disconnect still ends a borrow. Never turn our own deadline
          // into permission to retry an unanswered load.
          if (cutOff) {
            cutoffs++;
            return Effect.logWarning(
              "Codex resume outcome unknown after forced disconnect. This thread stays blocked for this deliverer's lifetime."
            );
          }
          pending.delete(threadId);
          // Never bank a success against a future loss, or let concurrent
          // handbacks restore the same slot twice. The old IDs stay pending.
          if (!gate.enrolled && handedBack && restored < cutoffsAtSend) {
            restored++;
            return Effect.logInfo(
              "Codex resume and unsubscribe confirmed. Restored one borrow slot for other threads."
            );
          }
          return Effect.void;
        })
      ),
      gate.use,
      Effect.forkIn(options.scope, { startImmediately: true })
    );
    return yield* Fiber.join(fiber).pipe(
      // Only the exact failure observed here can justify a retry or a held
      // result. A socket write can throw the same text after a partial send.
      Effect.tapError((error) => {
        if (!progress.answered || error.method !== "thread/resume") return Effect.void;
        attempt.refusal = error;
        return activeWriter(error)
          ? Effect.annotateCurrentSpan("codex.resume.refusal", "active_writer")
          : Effect.void;
      }),
      Effect.onInterrupt(() =>
        progress.sent ? Deferred.succeed(abandoned, undefined) : Fiber.interrupt(fiber)
      )
    );
  });
  return {
    blocked,
    borrow: (threadId, issue) =>
      Effect.clockWith((clock) => {
        if (issue && !gate.ordinary) return Effect.fail(gate.refused);
        const state: Attempt = { sent: false, loaded: false };
        const expires = (duration: Duration.Duration) =>
          Duration.isFinite(duration)
            ? clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(duration)
            : undefined;
        const outer = expires(deadline);
        const attempt = Effect.suspend(() => {
          // A closing retry repeats the check within this attempt. A daemon
          // start permits a new attempt but cannot extend the whole borrow.
          const end = expires(timeout);
          const load = resume(
            threadId,
            state,
            issue,
            outer !== undefined && (end === undefined || outer < end) ? outer : end
          );
          return load.pipe(
            Effect.catchIf(
              (error) => error === state.refusal && closing(error),
              () => Effect.andThen(Effect.sleep(CLOSING_RETRY), load)
            ),
            timeLimit("thread/resume", timeout)
          );
        });
        const start = Effect.gen(function* () {
          const current = yield* CodexRouteCurrent;
          if (!current()) return yield* gate.refused;
          const valid = options.status
            ? yield* checkDispatch(options.status, gate, "start", outer)
            : current;
          if (gate.ordinary && typeof options.start !== "function") return yield* gate.refused;
          const command =
            typeof options.start === "function"
              ? options.start(permission("start", issue, threadId, outer))
              : options.start;
          return yield* Effect.provideService(command, CodexRouteCurrent, valid);
        });
        return attempt.pipe(
          Effect.catchIf(
            (error) => !gate.enrolled && !options.owner && notListening(error),
            () => Effect.andThen(gate.use(start), attempt)
          ),
          timeLimit("borrow", deadline),
          // An outer deadline can expire first during a comparison on the closing retry.
          Effect.mapError((error) =>
            options.owner && !state.sent && timedOut(error) ? ownerUnavailable() : error
          ),
          // A slow unsubscribe cannot turn a confirmed load into a failed one.
          Effect.catchIf(
            (error) => state.loaded && timedOut(error),
            () => Effect.succeed("loaded" as const)
          ),
          Effect.catchIf(
            (error) => error === state.refusal && activeWriter(error),
            () => Effect.succeed("held" as const)
          ),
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
const codexInput = (input: unknown, metadata?: unknown) => {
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

// Both thread/read and a full thread/turns/list page carry this turn shape.
const decodeTurns = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      id: Schema.NonEmptyString,
      itemsView: Schema.Literal("full"),
      status: Schema.Literals(["completed", "inProgress", "interrupted", "failed"]),
      completedAt: Schema.NullOr(Schema.Number),
      items: Schema.Array(
        Schema.Struct({
          type: Schema.NonEmptyString,
          id: Schema.NonEmptyString,
          clientId: Schema.optionalKey(Schema.NullOr(Schema.String)),
          content: Schema.optionalKey(Schema.Unknown),
        })
      ),
    })
  )
);

export function codexTurns(value: unknown): CodexTurn[] | undefined {
  const turns = decodeTurns(value);
  if (Option.isNone(turns)) return;
  const history: CodexTurn[] = [];
  for (const turn of turns.value) {
    const users: Array<CodexTurn["users"][number]> = [];
    for (const item of turn.items) {
      if (item.type !== "userMessage") continue;
      if (!Array.isArray(item.content)) return;
      users.push({
        itemId: item.id,
        clientId: item.clientId ?? undefined,
        ...codexInput(item.content),
      });
    }
    history.push({ turnId: turn.id, status: turn.status, completedAt: turn.completedAt, users });
  }
  return history;
}

// Start at the first page on each pass. A cursor is not a snapshot.
const listPages = Effect.fn("Codex.listPages")(function* (
  server: Effect.Success<ReturnType<typeof appServer>>,
  threadId: string
) {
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
});

/** The settlement scope owns the exclusive descriptor through its decision.
 * A probe can only initialize and list. Do not expose results before reaping it. */
export const recoverQueue = (
  codex: string | undefined,
  home: string,
  threadId: string,
  fd: number,
  current: () => boolean,
  verify: () => boolean = () => true,
  lifetime?: number
): Effect.Effect<readonly Queued[], CodexError> =>
  Effect.gen(function* () {
    const gate = makeAdmission();
    const probe = { fd, lifetime, clean: false, verify };
    const guarded = () => {
      try {
        return current() === true;
      } catch {
        return false;
      }
    };
    const items = yield* Effect.scoped(
      Effect.flatMap(appServer(codex, home, QUEUE_TIMEOUT, gate, probe), (server) =>
        listPages(server, threadId)
      )
    ).pipe(
      Effect.provideService(CodexRouteCurrent, guarded),
      Effect.mapError(() => gate.refused)
    );
    if (!probe.clean || !guarded()) return yield* gate.refused;
    return items;
  });

/** Hold CIM admission across the decision. The list-only helper borrows both
 * descriptors, so neither lifetime can end early if this parent disappears. */
export const fixedInspection = (
  store: SwitchStore,
  desktops: unknown,
  executable?: string
): FixedInspection =>
  Effect.fnUntraced(function* (instanceId, home, fd, current) {
    const refused = new CodexError({ method: "inspection", message: "Cannot verify fixed home" });
    let active = true;
    const lease = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          if (!current() || !store.current(home)) throw refused;
          if (desktops === true) return;
          const gate = helperAdmissions(desktops)?.(home, instanceId);
          const lifetime = gate?.();
          if (!gate || lifetime === undefined) throw refused;
          return { gate, lifetime };
        },
        catch: () => refused,
      }),
      (held) =>
        Effect.sync(() => {
          active = false;
          if (held) closeSync(held.lifetime);
        })
    );
    // A confirmed receipt may need only its scope closed, with no executable available.
    let usedHelper = false;
    const verify = () => {
      usedHelper = true;
      return store.verifyHelper(executable);
    };
    const valid = (checkHelper = false) => {
      try {
        active &&=
          current() &&
          store.current(home) &&
          (!lease || lease.gate(lease.lifetime) === lease.lifetime) &&
          (!checkHelper || verify());
      } catch {
        active = false;
      }
      return active;
    };
    return {
      current: () => valid(usedHelper),
      list: (threadId: string) =>
        recoverQueue(executable, home, threadId, fd, valid, verify, lease?.lifetime).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              active = false;
            })
          )
        ),
    };
  });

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
  gate = makeAdmission(),
  owner?:
    | (OwnerCheck & ({ readonly socket: string } | { readonly desktop: true }))
    | (StatusCheck & { readonly status: true })
) =>
  Effect.map(Effect.andThen(gate.acquire, appServer(codex, home, timeout, gate)), (server) => {
    const add = (
      threadId: string,
      text: string,
      onUnanswered?: (id: string, issuedAt?: number) => void,
      reservation?: ReservedAdd,
      deadlineNanos?: bigint,
      marks?: readonly string[],
      dispatch?: ReservedAdd
    ) =>
      Effect.clockWith((clock) => {
        if (gate.ordinary && !dispatch) return Effect.fail(gate.refused);
        let issuedAt: number | undefined;
        const clientUserMessageId =
          dispatch?.clientUserMessageId ?? reservation?.clientUserMessageId ?? Bun.randomUUIDv7();
        const progress: RequestProgress = {
          sent: false,
          answered: false,
          ...(reservation && { reservation }),
          ...(dispatch && { admit: dispatch.admit }),
          ...(deadlineNanos !== undefined && {
            expired: () => clock.monotonicTimeNanosUnsafe() >= deadlineNanos,
          }),
          onIssued: () => {
            issuedAt = clock.currentTimeMillisUnsafe();
          },
          reserve: () =>
            gate.record((journal) => journal.reserve(threadId, clientUserMessageId, text, marks)),
          onRefusal: () => gate.record((journal) => journal.refused(threadId, clientUserMessageId)),
          onSuccess: (result) =>
            gate.record((journal) =>
              journal.accepted(threadId, queuedItem(field(result, "queuedSubmission")))
            ),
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
        const send = server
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
                onUnanswered?.(clientUserMessageId, issuedAt);
              })
            )
          );
        if (!owner) return send;
        if ("desktop" in owner || "status" in owner) {
          if ("desktop" in owner && (!gate.enrolled || reservation || deadlineNanos === undefined))
            return Effect.fail(gate.refused);
          return Effect.gen(function* () {
            progress.ownerCurrent = yield* checkDispatch(
              owner,
              gate,
              "add",
              deadlineNanos,
              "desktop" in owner ? { thread: threadId, home } : undefined
            );
            return yield* send;
          });
        }
        if (reservation) return send;
        return Effect.scoped(
          Effect.gen(function* () {
            const checked = yield* checkedPeer(
              owner,
              owner.socket,
              home,
              gate,
              timeout,
              threadId,
              "add",
              deadlineNanos
            );
            progress.ownerCurrent = checked.current;
            return yield* send;
          })
        );
      });
    const listAll = Effect.fn("Codex.listQueue")(function* (threadId: string) {
      const items = yield* listPages(server, threadId).pipe(
        Effect.mapError(
          (cause) => new CodexError({ method: "thread/queue/list", message: cause.message })
        )
      );
      let needsHistory = false;
      if (
        !gate.record((journal) => {
          journal.listed?.(threadId, items);
          needsHistory = journal.needsHistory?.(threadId) === true;
        })
      )
        return yield* gate.refused;
      return { items, needsHistory };
    });
    const desktop = owner !== undefined && "desktop" in owner;
    const history = Effect.fn("Codex.queueHistory")(function* (threadId: string) {
      if (desktop) {
        const info = yield* server.request("thread/read", { threadId, includeTurns: false });
        const thread = field(info, "thread");
        const mode = field(thread, "historyMode");
        if (field(thread, "id") !== threadId || (mode !== "legacy" && mode !== "paginated"))
          return yield* new CodexError({
            method: "thread/read",
            message: "unconfirmed Desktop thread",
          });
        if (mode === "paginated") {
          const path = field(thread, "path");
          let client: string | undefined;
          if (
            !gate.record((journal) => {
              client = journal.missingClient?.(threadId);
            }) ||
            !client ||
            typeof path !== "string"
          )
            return yield* gate.refused;
          return yield* desktopHistory(home, path, threadId, client, codexInput).pipe(
            timeLimit("desktop-history", timeout)
          );
        }
      }
      const read = yield* server.request("thread/read", { threadId, includeTurns: true });
      const thread = field(read, "thread");
      const turns =
        threadId && field(thread, "id") === threadId
          ? codexTurns(field(thread, "turns"))
          : undefined;
      return { turns, verify: Effect.void };
    });
    const remove = (threadId: string, id: string, admit?: () => boolean) =>
      Effect.suspend(() => {
        if (gate.ordinary && !admit) return Effect.fail(gate.refused);
        const progress: RequestProgress = {
          sent: false,
          answered: false,
          ...(admit && { admit }),
          reserve: () => gate.record((activity) => activity.hazard?.("remove")),
          accepts: (result) => typeof field(result, "deleted") === "boolean",
          onSuccess: (result) =>
            field(result, "deleted") !== true ||
            gate.record((journal) => journal.removed(threadId, id)),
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
      });
    return {
      ...(gate.ordinary && {
        ordinary: {
          boundTo: (store) =>
            store === gate.ordinary &&
            home === store.defaultHome &&
            store.current(home) &&
            store.verifyHelper(codex),
          // Keep the ordinary checkedPeer path. Only the managed sender has
          // already performed its own comparison before reserving a write.
          add: (threadId, text, reservation, deadline, marks) =>
            add(threadId, text, undefined, undefined, deadline, marks, reservation),
          remove,
        },
      }),
      ...(owner &&
        "desktop" in owner &&
        gate.shared && {
          fixed: {
            boundTo: (store, instance, expectedHome) =>
              home === expectedHome &&
              owner.instance === instance &&
              gate.shared === store.shared &&
              gate.record((journal) => journal.verifyHelper?.(codex) === true),
            add: (threadId, text, reservation, deadline, marks) =>
              add(threadId, text, undefined, undefined, deadline, marks, reservation),
            remove,
          },
        }),
      ...(gate.enrolled && {
        awaitingCompletion: (threadId: string) =>
          gate.record((journal) => journal.needsHistory?.(threadId) === true),
        covered: (marks: readonly string[]) =>
          !gate.admission.isClosed() && gate.record((journal) => journal.covered?.(marks) === true),
      }),
      // Every page, so a waiting nudge further down is still found.
      list: (threadId, purpose?: "cleanup") =>
        Effect.gen(function* () {
          const before = yield* listAll(threadId);
          if (!before.needsHistory || (desktop && purpose === "cleanup")) return before.items;
          const evidence = yield* history(threadId);
          // A receipt may reappear while history is being read.
          const after = yield* listAll(threadId);
          if (!after.needsHistory) return after.items;
          yield* evidence.verify;
          const { turns } = evidence;
          if (!turns)
            return yield* new CodexError({
              method: "thread/read",
              message: "incomplete or mismatched thread history",
            });
          if (!gate.record((journal) => journal.observed?.(threadId, turns)))
            return yield* gate.refused;
          return after.items;
        }),
      add: (threadId, text, onUnanswered?, deadlineNanos?, marks?) =>
        add(threadId, text, onUnanswered, undefined, deadlineNanos, marks),
      addReserved: (threadId, text, reservation) => add(threadId, text, undefined, reservation),
      remove,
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
  scope: Scope.Scope,
  guard?:
    | string
    | {
        readonly defaultHome: string;
        readonly status: StatusCheck | undefined;
        readonly helper?: HelperGate | undefined;
      },
  activity?: HomeActivity,
  ordinary?: OrdinaryStore
): CodexConnections => {
  const home = canonicalHome(join(homedir(), ".codex"));
  const configured = process.env.CODEX_HOME;
  // Pin the inventory's default home even when it had no CIM entry. A retargeted
  // ~/.codex could now point at a managed sibling.
  if (
    !home ||
    (ordinary && (home !== ordinary.defaultHome || !ordinary.current(home))) ||
    (typeof guard === "object" && guard.defaultHome !== home) ||
    (configured !== undefined && canonicalHome(configured) !== home)
  ) {
    // Refuse only native wakes. Starting the writer and reading mail do not require Codex.
    const failure = Effect.fail(
      new CodexError({ method: "connect", message: "cannot verify CODEX_HOME as ~/.codex" })
    );
    return { openQueue: failure, daemon: { borrow: () => failure } };
  }
  const socket = join(home, "app-server-control", "app-server-control.sock");
  const gate = makeAdmission(
    activity,
    typeof guard === "object" ? guard.helper : undefined,
    ordinary
  );
  const status = typeof guard === "object" ? guard.status : undefined;
  const owner =
    typeof guard !== "string"
      ? undefined
      : {
          instance: guard,
          executable: join(homedir(), ".local/bin/codex-instance-manager"),
          socket,
        };
  return {
    admission: gate.admission,
    recoverQueue: (threadId, fd, current) =>
      recoverQueue(
        codex,
        home,
        threadId,
        fd,
        current,
        () => activity?.verifyHelper?.(codex) !== false
      ),
    daemon: daemonBorrower({
      home,
      socket,
      start: ordinary
        ? (permit) => startDaemon(codex, home, START_TIMEOUT, gate, permit)
        : startDaemon(codex, home, START_TIMEOUT, gate),
      scope,
      gate,
      ...(owner && { owner }),
      ...(status && { status }),
    }),
    openQueue: appServerQueue(
      codex,
      home,
      QUEUE_TIMEOUT,
      gate,
      status ? { ...status, status: true } : owner
    ),
  };
};

/** Retain the same ordinary borrower and owner checks across station visits. */
export const ordinaryConnections = (
  store: OrdinaryStore,
  executable: string | undefined,
  scope: Scope.Scope,
  ownerInstance?: string
) => codexConnections(executable, scope, ownerInstance, undefined, store);
