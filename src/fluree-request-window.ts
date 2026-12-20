import { Console, Effect } from "effect";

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
export const operations = [
  "info",
  "show",
  "events_open",
  "presence",
  "presence_witness",
  "message_history",
  "mailbox_history",
  "mailbox_projection",
  "guarded_query",
  "entry_query",
  "gateway_jsonld",
  "activity_log",
  "direct_scan",
  "sparql",
  "write",
] as const;
export const historyKinds = [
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
export const cuts = [
  "none",
  "unobserved",
  "below_observed_index",
  "below_observed_head",
  "at_observed_head",
] as const;
export const columns = [
  "started",
  "successfulHeaders",
  "refusedHeaders",
  "failedBeforeHeaders",
  "interruptedBeforeHeaders",
  "scopeSuccess",
  "scopeFailure",
  "scopeInterrupted",
] as const;

const kinds = [
  ...operations.filter((op) => op !== "mailbox_history" && op !== "events_open"),
  ...historyKinds,
];
export type Register = (
  origin: (typeof originsV3)[number],
  kind: (typeof kinds)[number] | "events_open",
  operation: (typeof operations)[number],
  cut: (typeof cuts)[number],
  began: number
) => (column: (typeof columns)[number], at: number) => void;

const BIN_MS = 15_000;
const BIN_COUNT = 140;
const DURATION_MS = BIN_MS * BIN_COUNT;
type Version = 2 | 3;
const table = (version: Version): readonly (typeof originsV3)[number][] =>
  version === 3 ? originsV3 : origins;

const add = (values: Uint32Array, index: number, change = 1) => {
  const next = values[index]! + change;
  if (!(next >= 0 && next <= 0xffff_ffff)) throw new RangeError();
  values[index] = next;
};

/** Per observation. Only finite series with activity allocate bins. */
export class WindowCounters {
  readonly requests: Uint32Array;
  readonly headerMs: Float64Array;
  readonly carry: Uint32Array;
  readonly bins: Array<Uint32Array | undefined>;
  readonly version: Version;

  constructor(version: Version = 2) {
    this.version = version;
    const sources = table(version).length;
    const summaries = sources * operations.length * cuts.length;
    const series = sources * kinds.length;
    this.requests = new Uint32Array(summaries * 5);
    this.headerMs = new Float64Array(summaries);
    this.carry = new Uint32Array(series * 2);
    this.bins = new Array(series);
  }

  record(request: number, series: number, index: number, offset: number, elapsed: number) {
    if (index < 0) throw new RangeError();
    if (request >= 0 && index < 5) {
      add(this.requests, request * 5 + index);
      if (index === 1 || index === 2) {
        const sum = this.headerMs[request]! + elapsed;
        if (!Number.isSafeInteger(sum)) throw new RangeError();
        this.headerMs[request] = sum;
      }
    }
    if (series < 0) return;
    if (offset < 0) {
      if (index === 0) {
        add(this.carry, 2 * series);
        add(this.carry, 2 * series + 1);
      } else {
        add(this.carry, 2 * series + (index < 5 ? 1 : 0), -1);
      }
      return;
    }
    const width = columns.length;
    const row = (this.bins[series] ??= new Uint32Array(BIN_COUNT * width));
    add(row, Math.floor(offset / BIN_MS) * width + index);
  }

  /** Prepare both lines before either write. Each tuple is decimal ASCII including one
   * delimiter charge, even for the last one. Never construct the dense JSON form. */
  encode(start: number): readonly [string, string] {
    let remaining = 480 * 1024;
    const requests: string[] = [];
    const carry: string[] = [];
    const bins: string[] = [];
    const collect = (target: string[], values: Uint32Array, width: number, base = 0) => {
      for (let i = 0; i < values.length; i += width) {
        const key = base + i / width;
        const row = values.subarray(i, i + width);
        if (!row.some(Boolean)) continue;
        const duration = target === requests ? `,${this.headerMs[key]}` : "";
        const tuple = `[${key},${row.join(",")}${duration}]`;
        remaining -= tuple.length + 1;
        if (remaining < 0) throw new RangeError();
        target.push(tuple);
      }
    };
    collect(requests, this.requests, 5);
    collect(carry, this.carry, 2);
    this.bins.forEach((values, series) => {
      if (values) collect(bins, values, columns.length, series * BIN_COUNT);
    });
    const common = JSON.stringify({
      version: this.version,
      start,
      durationMs: DURATION_MS,
      binMs: BIN_MS,
      binCount: BIN_COUNT,
      pid: process.pid,
      complete: true,
      counts: [requests.length, carry.length, bins.length],
    }).slice(0, -1);
    const summary = `fluree-request-summary-v${this.version} ${common},"requests":[`;
    const timeline = `fluree-request-timeline-v${this.version} ${common},"carry":[`;
    const between = '],"bins":[';
    const end = "]}";
    if (summary.length + timeline.length + between.length + end.length * 2 + 2 > 16 * 1024)
      throw new RangeError();
    return [
      summary + requests.join(",") + end,
      timeline + carry.join(",") + between + bins.join(",") + end,
    ];
  }
}

export const makeLongWindow = (
  start: number,
  created: number,
  clock: () => number,
  version: Version = 2
) => {
  const labels = table(version);
  const invalid = `fluree-request-v${version}-invalid`;
  const end = start + DURATION_MS;
  let last = created;
  let counters: WindowCounters | undefined = new WindowCounters(version);
  const discard = () => {
    counters = undefined;
  };
  const now = () => {
    try {
      const time = clock();
      if (Number.isSafeInteger(time) && time >= last) {
        last = time;
        return time;
      }
    } catch {
      // The observer may fail independently of the request.
    }
    discard();
    return end;
  };
  const register: Register = (origin, kind, operation, cut, began) => {
    const source = labels.indexOf(origin);
    const op = operations.indexOf(operation);
    const atCut = cuts.indexOf(cut);
    const reason = kind === "events_open" ? -1 : kinds.indexOf(kind);
    if (source < 0 || op < 0 || atCut < 0 || (kind !== "events_open" && reason < 0)) discard();
    if (version === 3) {
      // Every rank or encoding read is pinned. Generic search origins cover only other work.
      const phase =
        origin === "bus_history_text_rank" ||
        origin === "bus_history_text_encodings" ||
        origin === "bus_search_rank" ||
        origin === "bus_search_encodings";
      if (phase && (operation !== "gateway_jsonld" || kind !== operation || cut === "none"))
        discard();
      if (
        (origin === "bus_history_text" || origin === "bus_search") &&
        (operation === "gateway_jsonld" || kind === "gateway_jsonld")
      )
        discard();
    }
    const request = began < start ? -1 : (source * operations.length + op) * cuts.length + atCut;
    const series = reason < 0 ? -1 : source * kinds.length + reason;
    // A pending HTTP scope must not retain a detached counter array after expiry.
    return (column, at) => {
      if (at >= end) return;
      try {
        counters?.record(request, series, columns.indexOf(column), at - start, at - began);
      } catch {
        discard();
      }
    };
  };

  const seal = () => {
    const time = now();
    const data = counters;
    discard();
    return time >= end ? data?.encode(start) : undefined;
  };
  let claimed = false;
  const report = Effect.suspend(() => {
    if (claimed) return Effect.void;
    claimed = true;
    return Effect.gen(function* () {
      yield* Effect.sleep(Math.max(0, end - now()));
      const lines = seal();
      if (!lines) return yield* Console.log(invalid);
      yield* Console.log(lines[0]);
      yield* Console.log(lines[1]);
    }).pipe(
      Effect.ensuring(Effect.sync(discard)),
      Effect.catchDefect(() => Console.log(invalid).pipe(Effect.ignoreCause))
    );
  });
  return { version, end, now, stopped: () => counters === undefined, register, report };
};
