import type { Effect, Scope } from "effect";
import type { CodexError, Daemon, Queue } from "../../src/codex.ts";

export interface Native {
  readonly daemon: Daemon;
  readonly openQueue: Effect.Effect<Queue, CodexError, Scope.Scope>;
}
