import { type Runtime, validSession } from "@agent-bus/protocol/identity";
import { BusCallError, type Upstream } from "@agent-bus/upstream/contract";
import { Config, Effect, Option } from "effect";

/**
 * The session id the CLI presents for a runtime: `--session`, or the runtime's
 * own variable. It never falls back to another runtime's variable, since a
 * Codex process started from a Claude shell inherits the Claude session's id.
 */
export const sessionFor = Effect.fnUntraced(function* (
  runtime: Runtime,
  explicit: string | undefined
) {
  const variable =
    runtime === "codex"
      ? "CODEX_THREAD_ID"
      : runtime === "claude"
        ? "CLAUDE_CODE_SESSION_ID"
        : "AGENT_BUS_SESSION";
  const session = explicit ?? Option.getOrUndefined(yield* Effect.option(Config.String(variable)));
  return yield* validSession(session)
    ? Effect.succeed(session)
    : Effect.fail(
        new BusCallError({
          message:
            explicit === undefined
              ? `No usable session id for runtime ${runtime}: pass --session, or run where $${variable} is set.`
              : "--session is empty or an unexpanded placeholder.",
        })
      );
});

/** The runtime an address joined with, which picks the session id the CLI presents for it. */
export const runtimeOf = (lookup: Upstream["peers"], address: string) =>
  Effect.gen(function* () {
    const { peers } = yield* lookup();
    const peer = peers.find((candidate) => candidate.address === address);
    if (peer !== undefined) return peer.runtime;
    return yield* new BusCallError({
      message: `${address} has not joined the bus; join first, or pass --runtime.`,
    });
  });
