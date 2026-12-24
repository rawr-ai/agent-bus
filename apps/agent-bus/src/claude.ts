import { validSession } from "@agent-bus/protocol/identity";
import type { HookCalls } from "@agent-bus/upstream/contract";
import { Clock, Duration, Effect, Option, Schema } from "effect";

/** The pause between the hook's failing calls. */
export const WAKE_RETRY = Duration.seconds(5);
/** How long failing calls are retried before the hook gives up until the session's next arming point. */
export const WAKE_FAILING_FOR = Duration.minutes(10);

/** The session and lifecycle fields of a Claude Code hook's input that the wake uses. */
const HookInput = Schema.fromJsonString(
  Schema.Struct({
    session_id: Schema.optionalKey(Schema.String),
    hook_event_name: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(Schema.String),
  })
);

/**
 * What the session is told, one line per address. It carries no text from
 * other sessions: the hook's output enters the session's context as Claude
 * Code's own, so senders' text stays in `bus_read`'s result. A wake may land
 * mid-turn: a stale hint should not stop the work already in progress.
 */
export const formatWake = (address: string) =>
  `[agent-bus] New messages for ${JSON.stringify(address)}. Use bus_read unless your task requires keeping mail unread. session=$CLAUDE_CODE_SESSION_ID (shell). Empty or not yours: carry on quietly.`;

/**
 * Whether the hook's parent (Claude Code, or the shell it ran the hook in) is
 * the one it started with. A hook outliving its session would otherwise take
 * the session's next wake to nobody.
 */
const parentAlive = () => {
  const parent = process.ppid;
  return () => process.ppid === parent;
};

/**
 * The Claude Code wake: the agent-bus plugin runs it as an `asyncRewake` hook
 * when a session starts or resumes and whenever a turn ends, in the
 * background. It waits until an address the session owns has mail it hasn't
 * been woken for, and returns the nudge, which the hook prints to stderr and
 * exits 2 to wake the session; the woken turn's end starts the next. Returns
 * nothing (exit 0, no wake) when the input has no usable session, the session
 * owns no address, a newer hook took over, or calls keep failing for ten
 * minutes. With the session checked here, every failure is transient: `serve`
 * restarting, its store unavailable, or a `serve` from before `bus_wake`, which
 * a deploy replaces within that window. It marks nothing read: the session's
 * own `bus_read` does.
 *
 * The session is the hook input's `session_id`, which is the session's own
 * `CLAUDE_CODE_SESSION_ID` (after `/clear`, the new one).
 */
export const claudeWake = (
  input: string,
  wake: HookCalls["wake"],
  failingFor: Duration.Duration = WAKE_FAILING_FOR,
  /** Whether the session that started the hook is still there; an orphaned hook stops. */
  alive: () => boolean = parentAlive()
) =>
  Effect.gen(function* () {
    const hook = yield* Schema.decodeUnknownEffect(HookInput)(input).pipe(
      Effect.orElseSucceed(() => undefined)
    );
    const session = hook?.session_id;
    if (!validSession(session)) return Option.none<string>();
    // Compaction can discard a ring from context. Empty/error retries have emitted nothing;
    // this hook exits after its first nonempty response, while ordinary hooks stay suppressed.
    const fresh = hook?.hook_event_name === "SessionStart" && hook.source === "compact";
    const args = { session, ...(fresh ? { fresh: true } : {}) };
    let failingSince: number | undefined;
    while (alive()) {
      const result = yield* Effect.result(wake(args));
      if (result._tag === "Success") {
        failingSince = undefined;
        const { addresses, owns, superseded } = result.success;
        if (superseded || !owns) return Option.none<string>();
        if (addresses.length > 0) return Option.some(addresses.map(formatWake).join("\n"));
        continue;
      }
      const now = yield* Clock.currentTimeMillis;
      failingSince ??= now;
      if (now - failingSince >= Duration.toMillis(failingFor)) return Option.none<string>();
      yield* Effect.sleep(WAKE_RETRY);
    }
    return Option.none<string>();
  });
