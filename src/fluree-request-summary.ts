import { Cause, Console, Context, Effect, Exit, Predicate } from "effect";
import type { HttpClientResponse } from "effect/http";
import {
  columns,
  cuts,
  historyKinds,
  makeLongWindow,
  operations,
  origins,
  originsV3,
  type Register,
} from "./fluree-request-window.ts";

export type RequestOrigin = (typeof originsV3)[number];

export const RequestOrigin = Context.Reference<RequestOrigin>("agent-bus/FlureeRequestOrigin", {
  defaultValue: () => "unclassified",
});

export const withRequestOrigin = (origin: RequestOrigin) =>
  Effect.provideService(RequestOrigin, origin);

/** Refine only the dispatch being measured. Direct catalogue callers keep their origin. */
export const withSearchPhase = (phase: "rank" | "encodings") =>
  Effect.updateService(
    RequestOrigin,
    (origin): RequestOrigin =>
      origin === "bus_history_text" || origin === "bus_search" ? `${origin}_${phase}` : origin
  );

// Project before registration so older profiles keep their exact counters and insertion order.
const legacyOrigin = (origin: RequestOrigin): (typeof origins)[number] => {
  switch (origin) {
    case "bus_history_text":
    case "bus_history_text_rank":
    case "bus_history_text_encodings":
      return "bus_history";
    case "bus_search_rank":
    case "bus_search_encodings":
      return "bus_search";
    case "bus_saved_history":
      return "bus_saved_query";
    default:
      return origin;
  }
};

export type RequestOperation = (typeof operations)[number];
export type HistoryKind = (typeof historyKinds)[number];
export type RequestKind = Exclude<RequestOperation, "mailbox_history"> | HistoryKind;
const isHistory = (kind: RequestKind): kind is HistoryKind => historyKinds.some((k) => k === kind);

type CutClass = (typeof cuts)[number];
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

type Column = (typeof columns)[number];
interface Series {
  readonly origin: RequestOrigin;
  readonly kind: RequestKind;
  incoming: number;
  awaiting: number;
  readonly bins: Partial<Record<Column, number>>[];
}

const MAX_LEAD_MS = 15 * 60_000;

const observeWindow = (window: {
  readonly version: 1 | 2 | 3;
  readonly end: number;
  readonly now: () => number;
  readonly stopped: () => boolean;
  readonly register: Register;
  readonly report: Effect.Effect<void>;
}) => {
  const { end, now, stopped, register, report } = window;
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
    if (stopped()) return;
    lastHead = head;
    lastIndex =
      typeof index === "number" && Number.isSafeInteger(index) && index <= head ? index : undefined;
  };
  const begin = (origin: RequestOrigin, kind: RequestKind, t: number | undefined) => {
    const began = now();
    if (stopped() || began >= end) return;
    const operation = isHistory(kind) ? "mailbox_history" : kind;
    const cut = classify(t);
    const record = register(
      window.version === 3 ? origin : legacyOrigin(origin),
      kind,
      operation,
      cut,
      began
    );
    record("started", began);
    let pending = true;
    const headers = (exit: Exit.Exit<HttpClientResponse.HttpClientResponse, unknown>) => {
      const at = now();
      if (stopped() || at >= end || !pending) return;
      pending = false;
      const outcome = Exit.isSuccess(exit)
        ? exit.value.status >= 200 && exit.value.status < 300
          ? "successfulHeaders"
          : "refusedHeaders"
        : Cause.hasInterrupts(exit.cause)
          ? "interruptedBeforeHeaders"
          : "failedBeforeHeaders";
      record(outcome, at);
    };
    const close = (exit: Exit.Exit<unknown, unknown>) => {
      if (stopped()) return;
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
      if (stopped() || now() >= end) return request;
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

  return { observe, hints, report };
};

const shortSummary = (start: number, now: () => number) => {
  const end = start + WINDOW_MS;
  const totals = new Map<string, Totals>();
  const series = new Map<string, Series>();
  let finished = false;
  const register: Register = (origin, kind, operation, cut, began) => {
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
    return (column, at) => {
      if (finished || at >= end) return;
      const closing =
        column === "scopeSuccess" || column === "scopeFailure" || column === "scopeInterrupted";
      if (!closing && counts) {
        counts[column]++;
        if (column === "successfulHeaders" || column === "refusedHeaders")
          counts.headerMs += Math.max(0, at - began);
      }
      if (!row) return;
      if (at < start) {
        if (column === "started") {
          row.incoming++;
          row.awaiting++;
        } else if (closing) {
          row.incoming--;
        } else {
          row.awaiting--;
        }
        return;
      }
      const bin = row.bins[Math.floor((at - start) / BIN_MS)];
      if (bin) bin[column] = (bin[column] ?? 0) + 1;
    };
  };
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
  return {
    ...observeWindow({ version: 1, end, now, stopped: () => finished, register, report }),
    snapshot,
    timeline,
  };
};

export type RequestSummary = ReturnType<typeof observeWindow>;

/** Numeric starts retain the original two-minute report. An explicit version selects
 * the longer observation. Invalid options leave the ordinary client untouched. */
export function makeRequestSummary(
  requested: number,
  now?: () => number
): ReturnType<typeof shortSummary> | undefined;
export function makeRequestSummary(
  requested: unknown,
  now?: () => number
): RequestSummary | undefined;
export function makeRequestSummary(requested: unknown, now = Date.now) {
  let start = requested;
  let version: 1 | 2 | 3 = 1;
  if (Predicate.isObject(requested)) {
    if (
      Object.keys(requested).length !== 2 ||
      !Object.hasOwn(requested, "start") ||
      !Object.hasOwn(requested, "version")
    )
      return undefined;
    const selected = requested.version;
    if (selected !== 2 && selected !== 3) return undefined;
    version = selected;
    start = requested.start;
  }
  if (typeof start !== "number" || !Number.isSafeInteger(start)) return undefined;
  try {
    const created = now();
    if (start < created || start > created + MAX_LEAD_MS) return undefined;
    if (version === 1) return shortSummary(start, now);
    if (!Number.isSafeInteger(created) || created < 0) return undefined;
    const window = makeLongWindow(start, created, now, version);
    return Number.isSafeInteger(window.end) ? observeWindow(window) : undefined;
  } catch {
    return undefined;
  }
}
