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

const historyKinds = [
  "receipt_type",
  "message_type",
  "ownership",
  "route_changes",
  "candidate_routes",
  "targeted_routes",
  "candidate_types",
  "candidate_events",
  "recent_recipients",
  "carriers",
] as const;

export type HistoryKind = (typeof historyKinds)[number];
export type RequestKind = Exclude<RequestOperation, "mailbox_history"> | HistoryKind;
const isHistory = (kind: RequestKind): kind is HistoryKind => historyKinds.some((k) => k === kind);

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
const BIN_MS = 5_000;

// Stable wire order. Header outcomes and closing a finite client scope are separate events.
const columns = [
  "started",
  "successfulHeaders",
  "refusedHeaders",
  "failedBeforeHeaders",
  "interruptedBeforeHeaders",
  "scopeSuccess",
  "scopeFailure",
  "scopeInterrupted",
] as const;
type Column = (typeof columns)[number];
interface Series {
  readonly origin: RequestOrigin;
  readonly kind: RequestKind;
  incoming: number;
  awaiting: number;
  readonly bins: Partial<Record<Column, number>>[];
}

const MAX_LEAD_MS = 15 * 60_000;

/**
 * The summary follows dispatches through headers. The timeline bins events by
 * their own timestamps, including calls still open at the start of the window.
 * A scope exit is local to the client. No request, URL or body is retained.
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
  const series = new Map<string, Series>();
  const begin = (origin: RequestOrigin, kind: RequestKind, t: number | undefined) => {
    const began = now();
    if (finished || began >= end) return;
    const operation = isHistory(kind) ? "mailbox_history" : kind;
    const cut = classify(t);
    let counts: Totals | undefined;
    // Preserve the original cohort. Calls already running at start appear only in the timeline.
    if (began >= start) {
      const key = `${origin}/${operation}/${cut}`;
      counts = totals.get(key);
      if (!counts) {
        counts = {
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
        totals.set(key, counts);
      }
      counts.started++;
    }

    let row: Series | undefined;
    if (kind !== "events_open") {
      const key = `${origin}/${kind}`;
      row = series.get(key);
      if (!row) {
        row = {
          origin,
          kind,
          incoming: 0,
          awaiting: 0,
          bins: Array.from({ length: WINDOW_MS / BIN_MS }, () => ({})),
        };
        series.set(key, row);
      }
    }
    const record = (column: Column, at: number) => {
      if (!row || finished || at >= end) return;
      if (at < start) {
        if (column === "started") {
          row.incoming++;
          row.awaiting++;
        } else if (
          column === "scopeSuccess" ||
          column === "scopeFailure" ||
          column === "scopeInterrupted"
        ) {
          row.incoming--;
        } else {
          row.awaiting--;
        }
        return;
      }
      const bin = row.bins[Math.floor((at - start) / BIN_MS)];
      if (bin) bin[column] = (bin[column] ?? 0) + 1;
    };
    record("started", began);
    let pending = true;
    const headers = (exit: Exit.Exit<HttpClientResponse.HttpClientResponse, unknown>) => {
      const at = now();
      if (finished || at >= end || !pending) return;
      pending = false;
      const outcome = Exit.isSuccess(exit)
        ? exit.value.status >= 200 && exit.value.status < 300
          ? "successfulHeaders"
          : "refusedHeaders"
        : Cause.hasInterrupts(exit.cause)
          ? "interruptedBeforeHeaders"
          : "failedBeforeHeaders";
      record(outcome, at);
      if (counts) {
        counts[outcome]++;
        if (Exit.isSuccess(exit)) counts.headerMs += Math.max(0, at - began);
      }
    };
    const close = (exit: Exit.Exit<unknown, unknown>) => {
      if (!row || finished) return;
      // Interruption can land after registration but before the HTTP effect starts.
      if (pending && Exit.isFailure(exit)) headers(Exit.failCause(exit.cause));
      record(
        Exit.isSuccess(exit)
          ? "scopeSuccess"
          : Cause.hasInterrupts(exit.cause)
            ? "scopeInterrupted"
            : "scopeFailure",
        now()
      );
    };
    return { headers, close };
  };
  const observe = <E, R>(
    kind: RequestKind,
    t: number | undefined,
    request: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>
  ) =>
    Effect.suspend(() => {
      if (finished || now() >= end) return request;
      return Effect.flatMap(RequestOrigin, (origin) => {
        const acquire = Effect.sync(() => begin(origin, kind, t));
        // The original scope owns response consumption, errors and interruption. No second reader.
        const registered =
          kind === "events_open"
            ? acquire
            : Effect.acquireRelease(acquire, (attempt, exit) =>
                Effect.sync(() => attempt?.close(exit))
              );
        return Effect.flatMap(registered, (attempt) =>
          attempt
            ? request.pipe(Effect.onExit((exit) => Effect.sync(() => attempt.headers(exit))))
            : request
        );
      });
    });
  const timeline = () => ({
    version: 1,
    start,
    durationMs: WINDOW_MS,
    binMs: BIN_MS,
    pid: process.pid,
    series: Array.from(series.values(), ({ origin, kind, incoming, awaiting, bins }) => ({
      origin,
      kind,
      incoming,
      awaiting,
      bins: bins.map((bin) => columns.map((name) => bin[name] ?? 0)),
    })),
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
    const detail = timeline();
    totals.clear();
    series.clear();
    yield* Console.log(`fluree-request-summary ${JSON.stringify(result)}`);
    yield* Console.log(`fluree-request-timeline ${JSON.stringify(detail)}`);
  });
  return { observe, hints, report, snapshot, timeline };
};

export type RequestSummary = NonNullable<ReturnType<typeof makeRequestSummary>>;
