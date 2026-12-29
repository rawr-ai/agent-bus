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

async function bounded(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number) {
  const bytes = new Uint8Array(limit);
  let used = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done)
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, used)
      );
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
export function compareOwner(
  owner: OwnerCheck,
  thread: string,
  pid: number,
  remainingMs: () => number,
  current: () => boolean,
  uncertainHelper: () => void
) {
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        if (
          !/^(?!(?:local|all)$)[a-z][a-z0-9_-]{0,31}$/.test(owner.instance) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(thread)
        )
          throw ownerUnavailable();
        if (!current()) throw ownerUnavailable();
        const child = Bun.spawn(
          [owner.executable, "compare-owner", owner.instance, thread, String(pid)],
          {
            detached: true,
            env: { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }
        );
        return { child, out: child.stdout.getReader(), err: child.stderr.getReader() };
      },
      catch: ownerUnavailable,
    }),
    ({ child, out, err }) =>
      Effect.tryPromise({
        try: async () => {
          const [exit, line] = await Promise.all([
            child.exited,
            bounded(out, 256),
            bounded(err, 0),
          ]);
          if (exit !== 0 || child.signalCode) throw ownerUnavailable();
          return line;
        },
        catch: ownerUnavailable,
      }),
    ({ child, out, err }, exit) =>
      Effect.promise(async () => {
        // Reaping CIM after interruption does not establish that it released
        // all of its own helpers before a replacement executor can start.
        if (Exit.hasInterrupts(exit) || child.signalCode || child.exitCode === null)
          uncertainHelper();
        try {
          await stopComparison(child, remainingMs);
        } finally {
          await Promise.allSettled([child.exited, out.cancel(), err.cancel()]);
        }
      })
  ).pipe(Effect.flatMap(verdict));
}
