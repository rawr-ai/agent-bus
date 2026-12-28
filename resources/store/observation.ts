import { LedgerError } from "@agent-bus/protocol/errors";
import { Context, Effect } from "effect";

// The ordinal order belongs to the v2 wire. A change needs a different version.
export const origins = [
  "unclassified",
  "provider_events",
  "codex_delivery",
  "bus_wake",
  "bus_wait",
  "bus_observe_wake",
  "bus_read",
  "bus_attention",
  "bus_write",
  "bus_orientation",
  "bus_peers",
  "bus_history",
  "bus_search",
  "bus_saved_query",
  "bus_sparql",
] as const;
// Only the outer dimension grows. Row and series strides remain identical.
export const originsV3 = [
  ...origins,
  "bus_history_text",
  "bus_history_text_rank",
  "bus_history_text_encodings",
  "bus_search_rank",
  "bus_search_encodings",
  "bus_saved_history",
] as const;

export type RequestOrigin = (typeof originsV3)[number];

export const RequestOrigin = Context.Reference<RequestOrigin>("agent-bus/FlureeRequestOrigin", {
  defaultValue: () => "unclassified",
});

export const withRequestOrigin = (origin: RequestOrigin) =>
  Effect.provideService(RequestOrigin, origin);

export const deadlineStages = [
  "presence",
  "state",
  "carriers",
  "candidates",
  "evidence",
  "guard",
  "wake",
  "attention",
] as const;
export type DeadlineStage = (typeof deadlineStages)[number];

/** Only these projections can label an interrupted mailbox request on a writer trace. */
export const tracedMailboxRequests: ReadonlySet<string> = new Set([
  "carriers",
  "candidate_routes",
  "targeted_routes",
  "candidate_types",
  "candidate_events",
  "mailbox_evidence",
  "route_changes",
  "presence",
  "presence_witness",
]);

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
