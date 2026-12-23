import { Data, type Effect, type Scope, type Semaphore } from "effect";
export class PageReadError extends Data.TaggedError("PageReadError")<{
  readonly reason: "tool" | "unavailable";
}> {}
export interface Pages {
  readonly permits: Semaphore.Semaphore;
  readonly timeout: number;
  readonly runQuery: (call: {
    readonly name: "history" | "search" | "peers" | "thread";
    readonly args: Record<string, unknown>;
    readonly t?: number;
    readonly cursor?: string;
  }) => Effect.Effect<unknown, PageReadError, Scope.Scope>;
}
