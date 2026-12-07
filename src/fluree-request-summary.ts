import { Cause, Console, Context, Effect, Exit } from "effect";
import type { HttpClientResponse } from "effect/http";

export type RequestOrigin =
  | "unclassified"
  | "provider_events"
  | "codex_delivery"
  | "bus_wake"
  | "bus_wait"
  | "bus_observe_wake"
  | "bus_read"
  | "bus_attention"
  | "bus_write"
  | "bus_orientation"
  | "bus_peers"
  | "bus_history"
  | "bus_search"
  | "bus_saved_query"
  | "bus_sparql";

export const RequestOrigin = Context.Reference<RequestOrigin>("agent-bus/FlureeRequestOrigin", {
  defaultValue: () => "unclassified",
});

export const withRequestOrigin = (origin: RequestOrigin) =>
  Effect.provideService(RequestOrigin, origin);

export type RequestOperation =
  | "info"
  | "show"
  | "events_open"
  | "presence"
  | "presence_witness"
  | "message_history"
  | "mailbox_history"
  | "mailbox_projection"
  | "guarded_query"
  | "entry_query"
  | "gateway_jsonld"
  | "activity_log"
  | "direct_scan"
  | "sparql"
  | "write";

type CutClass =
  | "none"
  | "unobserved"
  | "below_observed_index"
  | "below_observed_head"
  | "at_observed_head";

interface Totals {
  readonly origin: RequestOrigin;
  readonly operation: RequestOperation;
  readonly cut: CutClass;
  started: number;
  successfulHeaders: number;
  refusedHeaders: number;
  failedBeforeHeaders: number;
  interruptedBeforeHeaders: number;
  headerMs: number;
}

const WINDOW_MS = 120_000;
const MAX_LEAD_MS = 15 * 60_000;

/**
 * One short window, measured at dispatch and receipt of headers. In-flight
 * attempts at cutoff appear only in started. No request, URL or body is retained.
 */
export const makeRequestSummary = (requested: unknown, now = Date.now) => {
  const created = now();
  if (
    typeof requested !== "number" ||
    !Number.isSafeInteger(requested) ||
    requested < created ||
    requested > created + MAX_LEAD_MS
  )
    return undefined;

  const start = requested;
  const end = start + WINDOW_MS;
  const totals = new Map<string, Totals>();
  let finished = false;
  let lastHead: number | undefined;
  let lastIndex: number | undefined;
  const classify = (t: number | undefined): CutClass => {
    if (t === undefined) return "none";
    if (lastHead === undefined || t > lastHead) return "unobserved";
    if (t === lastHead) return "at_observed_head";
    return lastIndex !== undefined && t < lastIndex
      ? "below_observed_index"
      : "below_observed_head";
  };
  const hints = (head: number, index: unknown) => {
    if (finished) return;
    lastHead = head;
    lastIndex =
      typeof index === "number" && Number.isSafeInteger(index) && index <= head ? index : undefined;
  };
  const observe = <E, R>(
    operation: RequestOperation,
    t: number | undefined,
    request: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>
  ) =>
    Effect.suspend(() => {
      if (finished) return request;
      const began = now();
      if (began < start || began >= end) return request;
      return Effect.flatMap(RequestOrigin, (origin) => {
        const cut = classify(t);
        const key = `${origin}/${operation}/${cut}`;
        let row = totals.get(key);
        if (row === undefined) {
          row = {
            origin,
            operation,
            cut,
            started: 0,
            successfulHeaders: 0,
            refusedHeaders: 0,
            failedBeforeHeaders: 0,
            interruptedBeforeHeaders: 0,
            headerMs: 0,
          };
          totals.set(key, row);
        }
        const counts = row;
        counts.started++;
        return request.pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              const settled = now();
              if (settled >= end) return;
              if (Exit.isSuccess(exit)) {
                const status = exit.value.status;
                if (status >= 200 && status < 300) counts.successfulHeaders++;
                else counts.refusedHeaders++;
                counts.headerMs += Math.max(0, settled - began);
              } else if (Cause.hasInterrupts(exit.cause)) {
                counts.interruptedBeforeHeaders++;
              } else {
                counts.failedBeforeHeaders++;
              }
            })
          )
        );
      });
    });
  const snapshot = () => ({
    version: 1,
    start,
    durationMs: WINDOW_MS,
    pid: process.pid,
    requests: Array.from(totals.values(), (row) => ({ ...row })),
  });
  const report = Effect.gen(function* () {
    yield* Effect.sleep(Math.max(0, end - now()));
    if (finished) return;
    finished = true;
    const result = snapshot();
    totals.clear();
    yield* Console.log(`fluree-request-summary ${JSON.stringify(result)}`);
  });
  return { observe, hints, report, snapshot };
};

export type RequestSummary = NonNullable<ReturnType<typeof makeRequestSummary>>;
