import { LedgerError } from "@agent-bus/protocol/errors";
import { Context, Effect } from "effect";
import { RequestOrigin } from "./fluree-request-summary.ts";

export const deadlineStages = [
  "presence",
  "state",
  "carriers",
  "candidates",
  "guard",
  "wake",
  "attention",
] as const;
export type DeadlineStage = (typeof deadlineStages)[number];

export const DeadlineLog = Context.Reference<
  (stage: DeadlineStage, origin: RequestOrigin) => Effect.Effect<void>
>("agent-bus/DeadlineLog", { defaultValue: () => () => Effect.void });

// Only the timer that won can report a deadline. Interrupted parallel reads
// retain their own span and must never report a second timeout.
export const expired = (stage: DeadlineStage, message = "Fluree request timed out.") =>
  Effect.gen(function* () {
    yield* Effect.annotateCurrentSpan("mailbox.deadline", stage);
    const log = yield* DeadlineLog;
    yield* log(stage, yield* RequestOrigin);
    return yield* new LedgerError({ message });
  });
