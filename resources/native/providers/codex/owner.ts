import { homedir } from "node:os";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import { Effect, Exit, Option, Schema } from "effect";
import { CodexError } from "../../contract.ts";

// CIM allows 60 ms each for its reader and two lock helpers. Keep room for
// manager shutdown and a final hard stop inside the caller’s original budget.
export const OWNER_CLEANUP_MS = 300;

/** Only provider composition chooses these. No executable or instance comes from a join. */
export interface OwnerCheck {
  readonly instance: string;
  readonly executable: string;
}

export interface StatusCheck extends OwnerCheck {
  readonly current?: () => boolean;
}

export const ownerUnavailable = () =>
  new CodexError({ method: "compare-owner", message: "Codex owner could not be confirmed" });

const readVerdict = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      v: Schema.Literal(1),
      listener: Schema.Literals(["matched", "mismatched", "unknown"]),
      holder: Schema.Literals(["same", "empty", "other", "unknown"]),
    })
  )
);

/** The three fields are scalar and contain no colons. Reject extra separators,
 * including any duplicate keys JSON.parse would otherwise collapse. */
const verdict = Effect.fnUntraced(function* (line: string) {
  if (!/^[^\r\n]+\n$/.test(line) || line.split(":").length !== 4) return yield* ownerUnavailable();
  const result = readVerdict(line);
  if (Option.isNone(result)) return yield* ownerUnavailable();
  const { listener, holder } = result.value;
  if (listener === "mismatched")
    return yield* new CodexError({
      method: "compare-owner",
      message: "Codex listener does not match the selected account",
    });
  if (listener !== "matched" || holder === "unknown") return yield* ownerUnavailable();
  if (holder === "other")
    return yield* new CodexError({
      method: "compare-owner",
      message: "Another writer holds the Codex thread",
    });
  return holder;
});

type StatusMark = (
  event:
    | "spawn"
    | "spawned"
    | "stdout"
    | "stdoutEnd"
    | "stderrEnd"
    | "exit"
    | "release"
    | "released"
) => void;

async function bounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  end: "stdoutEnd" | "stderrEnd",
  mark?: StatusMark
) {
  const bytes = new Uint8Array(limit);
  let used = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      mark?.(end);
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, used)
      );
    }
    if (end === "stdoutEnd" && used === 0 && value.length > 0) mark?.("stdout");
    if (value.length > limit - used) throw ownerUnavailable();
    bytes.set(value, used);
    used += value.length;
  }
}

async function stopComparison(child: Bun.Subprocess, remainingMs: () => number) {
  const running = () => child.exitCode === null && child.signalCode === null;
  if (!running()) return;
  try {
    // The launcher execs CIM. TERM lets its scoped finalizers retire the reader
    // and release locks. Keep 50 ms for escalation and reap even on a late timer.
    child.kill("SIGTERM");
    const grace = Math.min(OWNER_CLEANUP_MS, remainingMs()) - 50;
    if (grace > 0) await Promise.race([child.exited, Bun.sleep(grace)]);
  } catch {
    // A signal can race exit. Check the leader again before escalating.
  }

  // Only this detached invocation leads the group. Never use the listener PID.
  const group = child.pid;
  if (!running()) return;
  if (Number.isSafeInteger(group) && group > 1 && group <= 2147483647) {
    try {
      process.kill(-group, "SIGKILL");
      return;
    } catch {
      // Do not retry a group signal. Fall back to the owned handle alone.
    }
  }
  if (running()) child.kill("SIGKILL");
}

/** The caller's deadline includes connection setup, evaluation and release. Keep
 * the native admission charged until the command exits, including on interruption. */
function observe(
  owner: OwnerCheck,
  target:
    | "status"
    | { readonly thread: string; readonly pid: number }
    | { readonly thread: string; readonly home: string },
  remainingMs: () => number,
  current: () => boolean,
  uncertainHelper?: () => void,
  mark?: StatusMark
) {
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        if (
          !/^(?!(?:local|all)$)[a-z][a-z0-9_-]{0,31}$/.test(owner.instance) ||
          (target !== "status" &&
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(target.thread))
        )
          throw ownerUnavailable();
        if (!current()) throw ownerUnavailable();
        mark?.("spawn");
        const child = Bun.spawn(
          target === "status"
            ? [owner.executable, "status", owner.instance]
            : "pid" in target
              ? [
                  owner.executable,
                  "compare-owner",
                  owner.instance,
                  target.thread,
                  String(target.pid),
                ]
              : [owner.executable, "desktop-holder", owner.instance, target.thread],
          {
            detached: true,
            env: {
              HOME: homedir(),
              PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
              ...(target !== "status" && "home" in target && { CODEX_HOME: target.home }),
            },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }
        );
        mark?.("spawned");
        return { child, out: child.stdout.getReader(), err: child.stderr.getReader() };
      },
      catch: ownerUnavailable,
    }),
    ({ child, out, err }) =>
      Effect.tryPromise({
        try: async () => {
          // Observe the exit awaited by this check. Bun's onExit callback can run later.
          const exited = mark
            ? child.exited.then((code) => {
                mark("exit");
                return code;
              })
            : child.exited;
          const [exit, line] = await Promise.all([
            exited,
            bounded(out, 256, "stdoutEnd", mark),
            bounded(err, 0, "stderrEnd", mark),
          ]);
          if (exit !== 0 || child.signalCode) throw ownerUnavailable();
          return line;
        },
        catch: ownerUnavailable,
      }),
    ({ child, out, err }, exit) =>
      Effect.promise(async () => {
        mark?.("release");
        // Reaping CIM after interruption does not establish that it released
        // all of its own helpers before a replacement executor can start.
        if (Exit.hasInterrupts(exit) || child.signalCode || child.exitCode === null)
          uncertainHelper?.();
        try {
          await stopComparison(child, remainingMs);
        } finally {
          await Promise.allSettled([child.exited, out.cancel(), err.cancel()]);
          mark?.("released");
        }
      })
  );
}

export function compareOwner(
  owner: OwnerCheck,
  thread: string,
  pid: number,
  remainingMs: () => number,
  current: () => boolean,
  uncertainHelper: () => void
) {
  return observe(owner, { thread, pid }, remainingMs, current, uncertainHelper).pipe(
    Effect.flatMap(verdict)
  );
}

/** A positive observation permits a queue attempt. It grants no authority
 * to load the thread and says nothing about who will later run a turn. */
export function desktopHolder(
  owner: OwnerCheck,
  thread: string,
  home: string,
  remainingMs: () => number,
  current: () => boolean
) {
  return observe(owner, { thread, home }, remainingMs, current).pipe(
    Effect.filterOrFail((line) => line === '{"v":1,"holder":"desktop"}\n', ownerUnavailable),
    Effect.mapError(
      () => new CodexError({ method: "desktop-holder", message: "Desktop holder not confirmed" })
    )
  );
}

const readStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      instance: Schema.String,
      pid: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2147483647 }))),
      paused: Schema.Boolean,
      quit: Schema.Boolean,
    })
  )
);

export const statusUnavailable = () =>
  new CodexError({ method: "status", message: "Codex instance status could not be confirmed" });

/** PID describes the GUI and quit inhibits its automatic relaunch. Only pause
 * asks ordinary writers to defer. A clear observation cannot fence a later switch. */
export const checkStatus = Effect.fnUntraced(function* (
  owner: StatusCheck,
  remainingMs: () => number,
  current: () => boolean,
  mark: StatusMark
) {
  const line = yield* observe(owner, "status", remainingMs, current, undefined, mark).pipe(
    Effect.mapError(statusUnavailable)
  );
  // All four fields are scalar. Reject duplicate keys before JSON parsing collapses them.
  if (!/^[^\r\n]+\n$/.test(line) || line.split(":").length !== 5) return yield* statusUnavailable();
  const status = readStatus(line);
  if (Option.isNone(status) || status.value.instance !== owner.instance)
    return yield* statusUnavailable();
  if (status.value.paused)
    return yield* new CodexError({ method: "status", message: "Codex instance paused" });
});
