import type { Origin } from "@agent-bus/protocol/messages";
import { Duration, Effect, Schema, type Scope } from "effect";

/** How long the daemon keeps a borrowed thread loaded once it is idle and unsubscribed. */
export const RELEASE_SECONDS = 5;

/** Can Codex resume unattended without changing permissions or waiting for input? */
export type ResumeCompatibility =
  | { readonly compatible: true }
  | { readonly compatible: false; readonly reason: string };

/** The lookup runs with the queue open. Inspect after closing it and releasing the address lock. */
export interface Rollout {
  readonly inspect: Effect.Effect<ResumeCompatibility>;
}

export class CodexError extends Schema.TaggedError<CodexError>()("CodexError", {
  method: Schema.String,
  message: Schema.String,
}) {}

export const timeLimit =
  (method: string, timeout: Duration.Duration) =>
  <A, R>(effect: Effect.Effect<A, CodexError, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new CodexError({ method, message: `no answer within ${Duration.format(timeout)}` })
        ),
    });

/** A deadline passed: the daemon, or whatever it waits on, isn't answering. */
export const timedOut = (error: CodexError) => error.message.startsWith("no answer within");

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
  readonly rollout: (threadId: string) => Effect.Effect<Rollout, CodexError>;
}

export interface CodexConnections {
  readonly daemon: Daemon;
  readonly openQueue: Effect.Effect<Queue, CodexError, Scope.Scope>;
}

export interface Native extends CodexConnections {
  readonly originFor: (cwd: string | undefined) => Effect.Effect<Origin>;
}
