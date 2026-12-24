import { expect, test } from "bun:test";
import { origins, originsV3, withRequestOrigin } from "@agent-bus/store/observation";
import {
  makeRequestSummary,
  type RequestSummary,
} from "@agent-bus/store/providers/fluree/request-summary";
import { Console, Deferred, Effect, Exit, Fiber } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import {
  columns,
  cuts,
  historyKinds,
  makeLongWindow,
  operations,
  WindowCounters,
} from "../resources/store/providers/fluree/request-window.ts";

const start = 1_900_000_000_000;
const end = 2_100_000;
const longReport = test.each([2, 3] as const);
const selected = { version: 2, start };

test("wire ordinals are fixed independently of TypeScript union order", () => {
  expect(origins.join(" ")).toBe(
    "unclassified provider_events codex_delivery bus_wake bus_wait bus_observe_wake bus_read bus_attention bus_write bus_orientation bus_peers bus_history bus_search bus_saved_query bus_sparql"
  );
  expect(originsV3).toEqual([
    ...origins,
    "bus_history_text",
    "bus_history_text_rank",
    "bus_history_text_encodings",
    "bus_search_rank",
    "bus_search_encodings",
    "bus_saved_history",
  ]);
  expect(operations.join(" ")).toBe(
    "info show events_open presence presence_witness message_history mailbox_history mailbox_projection guarded_query entry_query gateway_jsonld activity_log direct_scan sparql write"
  );
  expect(cuts.join(" ")).toBe(
    "none unobserved below_observed_index below_observed_head at_observed_head"
  );
  expect(historyKinds.join(" ")).toBe(
    "receipt_type message_type ownership route_changes candidate_routes targeted_routes candidate_types candidate_events recent_recipients carriers"
  );
  expect(columns.join(" ")).toBe(
    "started successfulHeaders refusedHeaders failedBeforeHeaders interruptedBeforeHeaders scopeSuccess scopeFailure scopeInterrupted"
  );
});
const http = HttpClientRequest.get("https://private-marker.invalid");
const response = (status = 200) =>
  HttpClientResponse.fromWeb(http, new Response("body-marker", { status }));
const fixture = (initial = 0, version = 2) => {
  let offset = initial;
  const summary = makeRequestSummary({ version, start }, () => start + offset);
  if (!summary) throw new Error("Expected the longer observation");
  return {
    summary,
    set: (value: number) => {
      offset = value;
    },
  };
};

const capture = (report: RequestSummary["report"]) => {
  const lines: string[] = [];
  const output = {
    ...globalThis.console,
    log: (s: string) => {
      lines.push(s);
    },
  };
  return { lines, run: report.pipe(Effect.provideService(Console.Console, output)) };
};

const common = (counts: number[], version = 2) => ({
  version,
  start,
  durationMs: end,
  binMs: 15_000,
  binCount: 140,
  pid: process.pid,
  complete: true,
  counts,
});
const pair = (requests: number[][], carry: number[][], bins: number[][], version = 2) => {
  const meta = common([requests.length, carry.length, bins.length], version);
  return [
    `fluree-request-summary-v${version} ` + JSON.stringify({ ...meta, requests }),
    `fluree-request-timeline-v${version} ` + JSON.stringify({ ...meta, carry, bins }),
  ];
};

test("requires the exact fixed profile and emits one empty pair for a fully elapsed window", async () => {
  for (const candidate of [
    undefined,
    null,
    "2",
    [],
    {},
    { start },
    { version: 1, start },
    { version: 4, start },
    { version: "3", start },
    { version: 3, start, binMs: 15_000 },
    { version: 3, start: start + 900_001 },
    { ...selected, binMs: 15_000 },
    { ...selected, durationMs: 0 },
    { ...selected, start: start + 0.5 },
    { ...selected, start: start - 1 },
    { ...selected, start: start + 900_001 },
    { ...selected, start: Infinity },
    { ...selected, start: String(start) },
  ])
    expect(makeRequestSummary(candidate, () => start)).toBeUndefined();
  expect(
    makeRequestSummary(
      { version: 2, start: Number.MAX_SAFE_INTEGER },
      () => Number.MAX_SAFE_INTEGER
    )
  ).toBeUndefined();
  expect(makeRequestSummary(selected, () => Number.NaN)).toBeUndefined();
  expect(
    makeRequestSummary(selected, () => {
      throw new Error("clock");
    })
  ).toBeUndefined();
  const { summary, set } = fixture(-900_000);
  set(end + 1);
  const { lines, run } = capture(summary.report);
  await Effect.runPromise(Effect.all([run, run], { concurrency: "unbounded" }));
  expect(lines).toEqual(pair([], [], []));
});

test("saved history preserves adjacent bin keys across the 16-bit boundary only in v3", async () => {
  for (const version of [2, 3]) {
    let at = start;
    const summary = makeRequestSummary({ version, start }, () => at)!;
    summary.hints(11, 9);
    for (const bin of [15, 16]) {
      at = start + bin * 15_000;
      await Effect.runPromise(
        summary
          .observe("gateway_jsonld", 11, Effect.succeed(response()))
          .pipe(withRequestOrigin("bus_saved_history"), Effect.scoped)
      );
    }
    at += end;
    const { run, lines } = capture(summary.report);
    await Effect.runPromise(Effect.all([run, run], { concurrency: "unbounded" }));
    // Operation 10 and cut 4. Kind 8 yields series 468 in v3, 307 in v2.
    const keys = version === 3 ? [65535, 65536] : [42995, 42996];
    expect(lines).toEqual(
      pair(
        [[version === 3 ? 1554 : 1029, 2, 2, 0, 0, 0, 0]],
        [],
        keys.map((key) => [key, 1, 1, 0, 0, 0, 1, 0, 0]),
        version
      )
    );
  }
});

test("v3 rejects ambiguous or impossible phase assignments", async () => {
  for (const assignment of [
    ["bus_history_text_rank", "info", "info", "unobserved"],
    ["bus_history_text_encodings", "gateway_jsonld", "info", "unobserved"],
    ["bus_search_rank", "info", "gateway_jsonld", "at_observed_head"],
    ["bus_search_encodings", "gateway_jsonld", "gateway_jsonld", "none"],
    ["bus_history_text", "gateway_jsonld", "gateway_jsonld", "below_observed_index"],
    ["bus_search", "gateway_jsonld", "gateway_jsonld", "below_observed_head"],
  ] as const) {
    const window = makeLongWindow(start, start, () => start + end, 3);
    const [origin, kind, operation, cut] = assignment;
    window.register(origin, kind, operation, cut, start)("started", start);
    const { run, lines } = capture(window.report);
    await Effect.runPromise(run);
    expect(lines).toEqual(["fluree-request-v3-invalid"]);
    expect(window.stopped()).toBe(true);
  }
});

test("v3 keeps carry and the scope exit under the same caller", async () => {
  let at = start - 1;
  const summary = makeRequestSummary({ version: 3, start }, () => at)!;
  await Effect.runPromise(
    summary.observe("gateway_jsonld", 11, Effect.succeed(response())).pipe(
      withRequestOrigin("bus_saved_history"),
      Effect.andThen(() => {
        at = start + 16 * 15_000;
        return Effect.void;
      }),
      Effect.scoped
    )
  );
  at = start + end;
  const { run, lines } = capture(summary.report);
  await Effect.runPromise(run);
  expect(lines).toEqual(pair([], [[468, 1, 0]], [[65536, 0, 0, 0, 0, 0, 1, 0, 0]], 3));
});

test("short and v2 reports fold new labels before allocating a row", async () => {
  const read = async (profile: unknown, refined: boolean) => {
    let at = start;
    const summary = makeRequestSummary(profile, () => at)!;
    for (const [label, legacy] of [
      ["bus_history_text", "bus_history"],
      ["bus_search_rank", "bus_search"],
      ["bus_saved_history", "bus_saved_query"],
      ["bus_history_text_rank", "bus_history"],
      ["bus_search_encodings", "bus_search"],
      ["bus_history_text_encodings", "bus_history"],
    ] as const) {
      await Effect.runPromise(
        summary
          .observe(
            label === "bus_history_text" ? "info" : "gateway_jsonld",
            11,
            Effect.succeed(response())
          )
          .pipe(withRequestOrigin(refined ? label : legacy), Effect.scoped)
      );
      at += 6600;
    }
    at += end;
    const { lines, run } = capture(summary.report);
    await Effect.runPromise(run);
    return lines;
  };
  for (const profile of [start, selected]) {
    const legacy = await read(profile, false);
    expect(legacy).toHaveLength(2);
    expect(await read(profile, true)).toEqual(legacy);
  }
});

test("numeric v1 keeps its nonempty wire, string labels, insertion order and dense bins", async () => {
  let time = start;
  const v1 = makeRequestSummary(start, () => time)!;
  for (const kind of ["candidate_events", "info"] as const) {
    await Effect.runPromise(
      v1.observe(kind, undefined, Effect.succeed(response())).pipe(Effect.scoped)
    );
  }
  const requests = ["mailbox_history", "info"].map((operation) => ({
    origin: "unclassified",
    operation,
    cut: "none",
    started: 1,
    successfulHeaders: 1,
    refusedHeaders: 0,
    failedBeforeHeaders: 0,
    interruptedBeforeHeaders: 0,
    headerMs: 0,
  }));
  const series = ["candidate_events", "info"].map((kind) => ({
    origin: "unclassified",
    kind,
    incoming: 0,
    awaiting: 0,
    bins: [[1, 1, 0, 0, 0, 1, 0, 0], ...Array.from({ length: 23 }, () => [0, 0, 0, 0, 0, 0, 0, 0])],
  }));
  time += 120_000;
  const { lines, run } = capture(v1.report);
  await Effect.runPromise(run);
  expect(lines).toEqual([
    "fluree-request-summary " +
      JSON.stringify({ version: 1, start, durationMs: 120_000, pid: process.pid, requests }),
    "fluree-request-timeline " +
      JSON.stringify({
        version: 1,
        start,
        durationMs: 120_000,
        binMs: 5000,
        pid: process.pid,
        series,
      }),
  ]);
});

longReport("v%d separates carry, cut, headers, scope exits and cutoff", async (version) => {
  const { summary, set } = fixture(-1, version);
  const { lines, run } = capture(summary.report);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* summary.observe("show", undefined, Effect.succeed(response())).pipe(Effect.scoped);
      const ready = yield* Deferred.make<void>();
      const pending = yield* Deferred.make<void>();
      const headers = yield* Deferred.make<void>();
      const body = yield* Effect.forkChild(
        summary
          .observe("info", undefined, Effect.succeed(response()))
          .pipe(
            Effect.andThen(Deferred.succeed(ready, undefined)),
            Effect.andThen(Effect.never),
            Effect.scoped
          )
      );
      const waiting = yield* Effect.forkChild(
        summary
          .observe(
            "info",
            undefined,
            Deferred.succeed(pending, undefined).pipe(
              Effect.andThen(Deferred.await(headers)),
              Effect.as(response())
            )
          )
          .pipe(Effect.scoped)
      );
      yield* Deferred.await(ready);
      yield* Deferred.await(pending);
      set(0);
      yield* Deferred.succeed(headers, undefined);
      yield* Fiber.join(waiting);
      yield* Fiber.interrupt(body);
      yield* summary
        .observe("events_open", undefined, Effect.succeed(response()))
        .pipe(Effect.scoped);

      set(14_999);
      const refused = yield* summary
        .observe(
          "show",
          undefined,
          Effect.sync(() => {
            set(15_000);
            return response(503);
          })
        )
        .pipe(
          Effect.andThen(() => {
            set(30_000);
            return Effect.fail("refused");
          }),
          Effect.scoped,
          Effect.exit
        );
      expect(Exit.isFailure(refused)).toBe(true);
      for (const kind of ["candidate_events", "ownership"] as const) {
        summary.hints(10, 9);
        yield* summary
          .observe(
            kind,
            10,
            Effect.sync(() => {
              summary.hints(20, 15);
              return response();
            })
          )
          .pipe(withRequestOrigin("bus_sparql"), Effect.scoped);
      }
      set(end - 1);
      yield* summary
        .observe(
          "write",
          20,
          Effect.sync(() => {
            set(end);
            return response();
          })
        )
        .pipe(withRequestOrigin("bus_sparql"), Effect.scoped);
      yield* summary.observe("show", undefined, Effect.succeed(response())).pipe(Effect.scoped);
      yield* run;
    })
  );
  expect(lines).toEqual(
    pair(
      [
        [5, 1, 0, 1, 0, 0, 1],
        [10, 1, 1, 0, 0, 0, 0],
        [1084, 2, 2, 0, 0, 0, 0],
        [1124, 1, 0, 0, 0, 0, 0],
      ],
      [[0, 2, 1]],
      [
        [0, 0, 1, 0, 0, 0, 1, 0, 1],
        [140, 1, 0, 0, 0, 0, 0, 0, 0],
        [141, 0, 0, 1, 0, 0, 0, 0, 0],
        [142, 0, 0, 0, 0, 0, 0, 1, 0],
        [46899, 1, 0, 0, 0, 0, 0, 0, 0],
        [47182, 1, 1, 0, 0, 0, 1, 0, 0],
        [47882, 1, 1, 0, 0, 0, 1, 0, 0],
      ],
      version
    )
  );
});

test("measurement expiry releases the observer without ending pending scopes or consuming responses", async () => {
  const { summary, set } = fixture();
  const { lines, run } = capture(summary.report);
  let closes = 0;
  await Effect.runPromise(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const held = yield* Effect.forkChild(
        summary.observe("info", undefined, Effect.succeed(response())).pipe(
          Effect.andThen(
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                closes++;
              })
            )
          ),
          Effect.andThen(Deferred.succeed(ready, undefined)),
          Effect.andThen(Effect.never),
          Effect.scoped
        )
      );
      yield* Deferred.await(ready);
      const interrupted = yield* Effect.forkChild(
        summary.observe("show", undefined, Effect.never).pipe(Effect.scoped),
        { startImmediately: true }
      );
      yield* Fiber.interrupt(interrupted);
      const network = yield* summary
        .observe("show", undefined, Effect.fail("private-marker"))
        .pipe(Effect.scoped, Effect.exit);
      expect(Exit.isFailure(network)).toBe(true);
      const after = yield* Effect.forkChild(
        summary.observe("info", undefined, Effect.never).pipe(Effect.scoped),
        { startImmediately: true }
      );
      set(end + 1);
      yield* Fiber.interrupt(after);
      yield* run;
      expect(closes).toBe(0);
      yield* Fiber.interrupt(held);
      yield* run;
    })
  );
  expect(closes).toBe(1);
  expect(lines).toEqual(
    pair(
      [
        [0, 2, 1, 0, 0, 0, 0],
        [5, 2, 0, 0, 1, 1, 0],
      ],
      [],
      [
        [0, 2, 1, 0, 0, 0, 0, 0, 0],
        [140, 2, 0, 0, 1, 1, 0, 1, 1],
      ]
    )
  );
});

longReport("v%d isolates clock and reporting failures from requests", async (version) => {
  const profile = { version, start };
  for (const failure of ["regress", "throw", "log", "early"] as const) {
    let time = start;
    let calls = 0;
    const summary = makeRequestSummary(profile, () => {
      if (failure === "throw" && calls > 0) throw new Error("clock");
      return time;
    })!;
    const result = await Effect.runPromise(
      summary
        .observe(
          "info",
          undefined,
          Effect.sync(() => {
            calls++;
            if (failure === "regress") time--;
            return response(503);
          })
        )
        .pipe(Effect.scoped)
    );
    expect(result.status).toBe(503);
    expect(calls).toBe(1);
    let writeCount = 0;
    const lines: string[] = [];
    const output = {
      ...globalThis.console,
      log: (s: string) => {
        if (++writeCount === 2 && failure === "log") throw new Error("logger");
        lines.push(s);
      },
    };
    time = start + end;
    if (failure === "early") {
      let reads = 0;
      const early = makeRequestSummary(profile, () => (++reads === 1 ? start : start + end - 1))!;
      await Effect.runPromise(early.report.pipe(Effect.provideService(Console.Console, output)));
    } else
      await Effect.runPromise(summary.report.pipe(Effect.provideService(Console.Console, output)));
    expect(lines.at(-1)).toBe(`fluree-request-v${version}-invalid`);
    expect(lines.some((l) => l.includes("timeline-v"))).toBe(false);
  }
});

test("checked counters refuse wrap, underflow and unsafe accumulated milliseconds", () => {
  const state = new WindowCounters();
  state.requests[0] = 0xffff_fffe;
  state.record(0, 0, 0, 0, 0);
  expect(state.requests[0]).toBe(0xffff_ffff);
  expect(() => state.record(0, 0, 0, 0, 0)).toThrow(RangeError);
  expect(state.requests[0]).toBe(0xffff_ffff);
  expect(() => state.record(-1, 0, 1, -1, 0)).toThrow(RangeError);
  state.headerMs[1] = Number.MAX_SAFE_INTEGER - 1;
  state.record(1, -1, 1, 1, 1);
  expect(state.headerMs[1]).toBe(Number.MAX_SAFE_INTEGER);
  expect(() => state.record(1, -1, 1, 1, 1)).toThrow(RangeError);
  expect(state.headerMs[1]).toBe(Number.MAX_SAFE_INTEGER);
});

longReport("v%d respects the inclusive tuple budget without dense padding", (version) => {
  // Independent conserved tuple construction. Every finite cell has one closed success.
  const counters = new WindowCounters(version);
  const keys = new Set<number>();
  for (let i = 0; i <= 20852; i++) {
    const series = Math.floor(i / 140);
    const kind = series % 23;
    const operation = [0, 1, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14][kind] ?? 6;
    const key = (Math.floor(series / 23) * 15 + operation) * 5;
    keys.add(key);
    for (const col of [0, 1, 5]) counters.record(key, series, col, (i % 140) * 15_000, 0);
  }
  const ordered = [...keys].sort((a, b) => a - b);
  expect(ordered).toHaveLength(95);
  for (const n of [75, 76]) {
    for (const key of ordered.slice(0, n)) counters.headerMs[key] = 10;
    const lines = counters.encode(start);
    const requests = JSON.parse(lines[0].split(" ")[1]!).requests as number[][];
    const detail = JSON.parse(lines[1].split(" ")[1]!);
    expect(detail.counts).toEqual([95, 0, 20853]);
    expect(detail.bins[139]).toEqual([139, 1, 1, 0, 0, 0, 1, 0, 0]);
    expect(detail.bins[140]).toEqual([140, 1, 1, 0, 0, 0, 1, 0, 0]);
    const rows: number[][] = [...requests, ...detail.carry, ...detail.bins];
    const charge = rows.reduce(
      (total, row) => total + Buffer.byteLength(JSON.stringify(row)) + 1,
      0
    );
    expect(charge).toBe(491444 + n);
    const bytes = Buffer.byteLength(lines.join("\n") + "\n");
    expect(bytes - charge + 2).toBeLessThanOrEqual(16 * 1024);
    expect(bytes).toBeLessThanOrEqual(512 * 1024);
  }
  counters.headerMs[ordered[76]!] = 10;
  expect(() => counters.encode(start)).toThrow(RangeError);
});

longReport("v%d releases storage on saturation and reports once", async (version) => {
  let now = start;
  const window = makeLongWindow(start, start, () => now, version);
  for (const origin of origins) {
    if (version === 3 && origin === "bus_search") continue;
    for (const op of operations) {
      if (op === "events_open" || op === "mailbox_history") continue;
      for (let bin = 0; bin < 140; bin++) {
        const at = start + bin * 15_000;
        window.register(origin, op, op, "none", at)("started", at);
      }
    }
  }
  expect(window.stopped()).toBe(false);
  now += end;
  const { run, lines } = capture(window.report);
  await Effect.runPromise(run);
  expect(lines).toEqual([`fluree-request-v${version}-invalid`]);
  expect(window.stopped()).toBe(true);
});

test("the scheduled pair leaves an active HTTP body in its caller's scope", async () => {
  const { summary, set } = fixture(-1);
  const { lines, run } = capture(summary.report);
  let requests = 0;
  let aborts = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests++;
      request.signal.addEventListener(
        "abort",
        () => {
          aborts++;
        },
        { once: true }
      );
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("body-marker"));
          },
        })
      );
    },
  });
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = HttpClient.withScope(yield* HttpClient.HttpClient);
        const ready = yield* Deferred.make<void>();
        const responseBody = yield* Effect.forkChild(
          summary.observe("info", undefined, client.get(server.url.href)).pipe(
            Effect.flatMap((res) => Effect.andThen(Deferred.succeed(ready, undefined), res.text)),
            Effect.scoped
          )
        );
        yield* Deferred.await(ready);
        const reporter = yield* Effect.forkChild(run, { startImmediately: true });
        set(end - 1);
        yield* TestClock.adjust(end);
        expect(lines).toEqual([]);
        set(end);
        yield* TestClock.adjust(1);
        yield* Fiber.join(reporter);
        expect(lines).toEqual(pair([], [[0, 1, 0]], []));
        expect(aborts).toBe(0);
        yield* Fiber.interrupt(responseBody);
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provide(TestClock.layer()))
    );
    const until = performance.now() + 2000;
    while (!aborts && performance.now() < until) await Bun.sleep(2);
    expect(aborts).toBe(1);
    expect(requests).toBe(1);
  } finally {
    server.stop(true);
  }
});

test.each([0, 1])(
  "bin 139 keeps 14999 ms of header time when the scope ends at cutoff + %i ms",
  async (delay) => {
    for (const finish of [Effect.void, Effect.fail("decode"), Effect.interrupt]) {
      const { summary, set } = fixture();
      const { lines, run } = capture(summary.report);
      set(end - 15_000);
      const result = await Effect.runPromise(
        summary
          .observe(
            "info",
            undefined,
            Effect.sync(() => {
              set(end - 1);
              return response();
            })
          )
          .pipe(
            Effect.andThen(() => {
              set(end + delay);
              return finish;
            }),
            Effect.scoped,
            Effect.exit
          )
      );
      expect(Exit.isSuccess(result)).toBe(finish === Effect.void);
      await Effect.runPromise(run);
      expect(lines).toEqual(pair([[0, 1, 1, 0, 0, 0, 14999]], [], [[139, 1, 1, 0, 0, 0, 0, 0, 0]]));
    }
  }
);

test("interrupting the reporter during sleep permanently detaches counting", async () => {
  const window = makeLongWindow(start, start, () => start);
  const { run, lines } = capture(window.report);
  const task = Effect.runFork(run);
  await Effect.runPromise(Fiber.interrupt(task));
  expect(window.stopped()).toBe(true);
  expect(lines).toEqual([]);
});
