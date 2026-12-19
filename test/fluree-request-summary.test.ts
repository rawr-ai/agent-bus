import { expect, test } from "bun:test";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Console, Deferred, Effect, Fiber, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import * as Bus from "../src/Bus.ts";
import { layerFluree } from "../src/Fluree.ts";
import { makeRequestSummary, withRequestOrigin } from "../src/fluree-request-summary.ts";
import { Ledger } from "../src/Ledger.ts";
import * as Serve from "../src/serve.ts";

const epoch = 1_900_000_000_000;
const recording = (initial = epoch) => {
  let now = initial;
  const summary = makeRequestSummary(epoch, () => now);
  if (summary === undefined) throw new Error("The fixture window was not created.");
  return {
    summary,
    setNow: (value: number) => {
      now = value;
    },
  };
};

test("sums dispatched headers and reports an empty epoch at most once", async () => {
  const { summary, setNow } = recording();
  const request = HttpClientRequest.get("https://private-marker.invalid/path");
  const response = (status: number) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response("body-marker", { status })));
  const beforeHeaders = summary
    .observe("gateway_jsonld", undefined, Effect.never)
    .pipe(Effect.scoped);
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const held = yield* Effect.forkChild(
        summary
          .observe(
            "gateway_jsonld",
            7,
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            })
          )
          .pipe(withRequestOrigin("bus_search"), Effect.scoped)
      );
      yield* Deferred.await(started);
      yield* summary.observe("show", undefined, response(200)).pipe(Effect.scoped);
      yield* summary.observe("info", undefined, response(503)).pipe(Effect.scoped);
      yield* Fiber.interrupt(held);
      const crossing = yield* Effect.forkChild(beforeHeaders, { startImmediately: true });
      setNow(epoch + 120_000);
      yield* Fiber.interrupt(crossing);
      yield* summary.observe("write", undefined, response(200)).pipe(Effect.scoped);
    })
  );
  expect(summary.snapshot().requests).toEqual([
    {
      origin: "bus_search",
      operation: "gateway_jsonld",
      cut: "unobserved",
      started: 1,
      successfulHeaders: 0,
      refusedHeaders: 0,
      interruptedBeforeHeaders: 1,
      failedBeforeHeaders: 0,
      headerMs: 0,
    },
    {
      origin: "unclassified",
      operation: "show",
      cut: "none",
      started: 1,
      successfulHeaders: 1,
      refusedHeaders: 0,
      interruptedBeforeHeaders: 0,
      failedBeforeHeaders: 0,
      headerMs: 0,
    },
    {
      origin: "unclassified",
      operation: "info",
      cut: "none",
      started: 1,
      successfulHeaders: 0,
      refusedHeaders: 1,
      interruptedBeforeHeaders: 0,
      failedBeforeHeaders: 0,
      headerMs: 0,
    },
    {
      origin: "unclassified",
      operation: "gateway_jsonld",
      cut: "none",
      started: 1,
      successfulHeaders: 0,
      refusedHeaders: 0,
      interruptedBeforeHeaders: 0,
      failedBeforeHeaders: 0,
      headerMs: 0,
    },
  ]);

  const finite = summary.timeline().series;
  expect(
    finite.find((row) => row.kind === "gateway_jsonld" && row.origin === "bus_search")?.bins[0]
  ).toEqual([1, 0, 0, 0, 1, 0, 0, 1]);
  expect(
    finite.find((row) => row.kind === "gateway_jsonld" && row.origin === "unclassified")?.bins[0]
  ).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  expect(JSON.stringify(finite)).not.toMatch(/private-marker|body-marker/);
  const empty = recording().summary;
  const lines: unknown[][] = [];
  const capture = {
    ...globalThis.console,
    log: (...args: unknown[]) => {
      lines.push(args);
    },
  };
  await Effect.runPromise(
    Effect.gen(function* () {
      const a = yield* Effect.forkChild(empty.report);
      yield* TestClock.adjust("120 seconds");
      yield* Fiber.join(a);
      const b = yield* Effect.forkChild(empty.report);
      yield* TestClock.adjust("120 seconds");
      yield* Fiber.join(b);
    }).pipe(Effect.provide(TestClock.layer()), Effect.provideService(Console.Console, capture))
  );
  expect(lines).toEqual([
    [
      `fluree-request-summary ${JSON.stringify({
        version: 1,
        start: epoch,
        durationMs: 120_000,
        pid: process.pid,
        requests: [],
      })}`,
    ],
    [
      `fluree-request-timeline ${JSON.stringify({
        version: 1,
        start: epoch,
        durationMs: 120_000,
        binMs: 5_000,
        pid: process.pid,
        series: [],
      })}`,
    ],
  ]);
  expect(makeRequestSummary(undefined, () => epoch)).toBeUndefined();
  expect(makeRequestSummary(epoch - 1, () => epoch)).toBeUndefined();
  expect(makeRequestSummary(epoch + 24 * 3_600_000, () => epoch)).toBeUndefined();
});

test("carries in open calls, counts events in their own bins and freezes at the exclusive end", async () => {
  const { summary, setNow } = recording(epoch - 1);
  const request = HttpClientRequest.get("https://example.invalid/private");
  const responseAt = (offset: number) =>
    Effect.sync(() => {
      setNow(epoch + offset);
      return HttpClientResponse.fromWeb(request, new Response("private"));
    });
  await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        summary
          .observe("receipt_type", 7, responseAt(0))
          .pipe(
            Effect.andThen(Deferred.succeed(entered, undefined)),
            Effect.andThen(Deferred.await(release)),
            Effect.scoped
          )
      );
      yield* Deferred.await(entered);
      summary.hints(7, 5);
      setNow(epoch + 4_999);
      const received = yield* Deferred.make<void>();
      const second = yield* Effect.forkChild(
        summary
          .observe("receipt_type", 7, responseAt(5_000))
          .pipe(
            Effect.andThen(Deferred.succeed(received, undefined)),
            Effect.andThen(Effect.never),
            Effect.scoped
          )
      );
      yield* Deferred.await(received);
      summary.hints(10, 9);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      setNow(epoch + 10_000);
      yield* Fiber.interrupt(second);
      setNow(epoch + 119_999);
      yield* summary.observe("receipt_type", 7, responseAt(120_000)).pipe(Effect.scoped);
    })
  );
  const { series } = summary.timeline();
  expect(series).toHaveLength(1);
  expect(series[0]).toMatchObject({ kind: "receipt_type", incoming: 1, awaiting: 1 });
  const bins = series[0]?.bins;
  expect(bins).toHaveLength(24);
  expect(bins?.[0]).toEqual([1, 1, 0, 0, 0, 0, 0, 0]);
  expect(bins?.[1]).toEqual([0, 1, 0, 0, 0, 1, 0, 0]);
  expect(bins?.[2]).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
  expect(
    bins
      ?.slice(3, 23)
      .flat()
      .every((count) => count === 0)
  ).toBe(true);
  expect(bins?.[23]).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  expect(summary.snapshot().requests).toMatchObject([
    { operation: "mailbox_history", cut: "at_observed_head", started: 1, successfulHeaders: 1 },
    { operation: "mailbox_history", cut: "below_observed_index", started: 1, successfulHeaders: 0 },
  ]);
});

test("separates scope failure from successful headers, header failure and subscription headers", async () => {
  const { summary } = recording();
  const request = HttpClientRequest.get("https://example.invalid/private");
  const ok = Effect.sync(() => HttpClientResponse.fromWeb(request, new Response()));
  const declined = Effect.sync(() =>
    HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }))
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* summary.observe("events_open", undefined, ok).pipe(Effect.scoped);
      yield* summary
        .observe("info", undefined, Effect.fail("private"))
        .pipe(Effect.scoped, Effect.exit);
      yield* summary
        .observe("info", undefined, ok)
        .pipe(Effect.andThen(Effect.fail("private")), Effect.scoped, Effect.exit);
      yield* summary
        .observe("info", undefined, declined)
        .pipe(Effect.andThen(Effect.fail("private")), Effect.scoped, Effect.exit);
    })
  );
  const result = summary.timeline();
  expect(result.series).toHaveLength(1);
  expect(result.series[0]?.bins[0]).toEqual([3, 1, 1, 1, 0, 0, 3, 0]);
  expect(summary.snapshot().requests[0]).toMatchObject({
    operation: "events_open",
    successfulHeaders: 1,
  });
  expect(JSON.stringify(result)).not.toContain("private");
});

test("interrupting a body already open at the start closes the transport and only its original scope", async () => {
  const { summary, setNow } = recording(epoch - 1);
  let aborted = false;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.includes("/show/")) {
        return Response.json({ id: "incarnation-marker" });
      }
      request.signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true }
      );
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // Flush a partial JSON response. Headers arrive while the decoder still needs the body.
            controller.enqueue(new TextEncoder().encode('{"ledger":'));
          },
        }),
        { headers: { "content-type": "application/json" } }
      );
    },
  });
  const until = async (ready: () => boolean) => {
    const end = performance.now() + 2_000;
    while (!ready() && performance.now() < end) await Bun.sleep(2);
    expect(ready()).toBe(true);
  };
  const read = Effect.runFork(
    Effect.flatMap(Ledger, (ledger) => ledger.end).pipe(
      Effect.provide(
        layerFluree(
          { url: provider.url.origin, ledger: "summary:main", token: "token-marker" },
          { existingOnly: true, requestSummary: summary }
        )
      ),
      Effect.provide(FetchHttpClient.layer)
    )
  );
  try {
    const info = () => summary.timeline().series.find((row) => row.kind === "info");
    await until(() => info()?.incoming === 1 && info()?.awaiting === 0);
    expect(aborted).toBe(false);
    setNow(epoch + 15_000);
    await Effect.runPromise(Fiber.interrupt(read));
    await until(() => aborted);
    const row = info();
    expect(row).toMatchObject({ incoming: 1, awaiting: 0 });
    expect(row?.bins[3]).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(row?.bins.flat().reduce((total, value) => total + value, 0)).toBe(1);
    expect(summary.snapshot().requests).toEqual([]);
    const lines: string[] = [];
    const capture = {
      ...globalThis.console,
      log: (line: string) => {
        lines.push(line);
      },
    };
    setNow(epoch + 120_000);
    await Effect.runPromise(summary.report.pipe(Effect.provideService(Console.Console, capture)));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"requests":[]');
    expect(lines[1]).toContain(JSON.stringify(row));
  } finally {
    await Effect.runPromise(Fiber.interrupt(read));
    provider.stop(true);
  }
});

test("counts real concurrent delivery and MCP paths without changing the MCP result", async () => {
  const digest = "ab".repeat(32);
  const metadata = "/v1/fluree/query/summary:main";
  const snapshot = `${metadata}@commit:${digest}`;
  const run = async (enabled: boolean | "long") => {
    const { summary } = recording();
    let now = epoch;
    const measurement =
      enabled === "long" ? makeRequestSummary({ version: 2, start: epoch }, () => now)! : summary;
    const presence = Promise.withResolvers<void>();
    const resumeDelivery = Promise.withResolvers<void>();
    const requests: string[] = [];
    const queries: Array<{ path: string; minT: string | null; body: string }> = [];
    const provider = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname);
        requests.push([request.method, path, request.headers.has("Authorization")].join(" "));
        if (path.includes("/info/")) return Response.json({ ledger: { t: 11, "index-t": 9 } });
        if (path.includes("/show/")) return Response.json({ id: "incarnation-marker" });
        if (path.endsWith("/events")) {
          return new Response(new ReadableStream(), {
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (path.endsWith("/query")) {
          presence.resolve();
          await resumeDelivery.promise;
          return Response.json([]);
        }
        if (request.method === "POST" && (path === metadata || path === snapshot)) {
          const body = await request.text();
          queries.push({ path, minT: request.headers.get("Fluree-Min-T"), body });
          if (path === snapshot) return Response.json([]);
          return Response.json({
            t: 11,
            rowCount: 1,
            hasMore: false,
            schema: { "?commit": "uri" },
            rows: [{ "?commit": `fluree:commit:sha256:${digest}` }],
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    const socket = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = Number(socket.url.port);
    socket.stop(true);
    const providers = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
    const state = Bus.layer("summary-fixture").pipe(
      Layer.provideMerge(
        layerFluree(
          {
            url: provider.url.origin,
            ledger: "summary:main",
            token: "token-marker",
          },
          { existingOnly: true, ...(enabled ? { requestSummary: measurement } : {}) }
        )
      ),
      Layer.provide(providers)
    );
    const runtime = ManagedRuntime.make(
      Serve.layer({
        port,
        version: "test",
        codex: "/no-codex-fixture",
      }).pipe(Layer.provide(state))
    );
    const client = new Client({ name: "request-summary-control", version: "test" });
    try {
      await runtime.runPromise(Effect.void);
      await presence.promise;
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
      );
      const page = await client.callTool({
        name: "bus_run_query",
        arguments: { name: "search", args: { text: "query-marker" }, t: 7 },
      });
      if (enabled === "long") {
        const lines: string[] = [];
        now += 2_100_000;
        await Effect.runPromise(
          measurement.report.pipe(
            Effect.provideService(Console.Console, {
              ...globalThis.console,
              log: (line: string) => {
                lines.push(line);
              },
            })
          )
        );
        expect(lines).toHaveLength(2);
        expect(lines[1]).toStartWith("fluree-request-timeline-v2 ");
        // bus_search (12), sparql (11) and gateway_jsonld (8) in the first bin.
        const { bins } = JSON.parse(lines[1]!.split(" ")[1]!);
        expect(bins).toContainEqual([40180, 2, 2, 0, 0, 0, 2, 0, 0]);
        expect(bins).toContainEqual([39760, 1, 1, 0, 0, 0, 1, 0, 0]);
        expect(lines.join("")).not.toMatch(
          /token-marker|query-marker|incarnation-marker|summary:main|txn-meta/
        );
      }
      const { requests: rows } = summary.snapshot();
      return { page, requests, queries, rows, timeline: summary.timeline() };
    } finally {
      resumeDelivery.resolve();
      await client.close();
      await runtime.dispose();
      provider.stop(true);
    }
  };
  const without = await run(false);
  const withSummary = await run(true);
  const longer = await run("long");
  expect(longer.page).toEqual(without.page);
  expect(longer.requests).toEqual(without.requests);
  expect(longer.queries).toEqual(without.queries);
  expect(without.page.isError).not.toBe(true);
  expect(without.page.structuredContent).toMatchObject({
    name: "search",
    t: 7,
    currentHeadT: 11,
    rows: [],
    exhausted: true,
    complete: false,
  });
  const probe = {
    path: metadata,
    minT: null,
    body: "SELECT ?commit FROM <txn-meta> WHERE { ?commit <https://ns.flur.ee/db#t> 7 } LIMIT 2",
  };
  expect(without.queries).toEqual([
    probe,
    { path: snapshot, minT: "7", body: expect.any(String) },
    probe,
  ]);
  expect(JSON.parse(without.queries[1]!.body).values).toEqual([["?q"], [["query-marker"]]]);
  expect(withSummary.page).toEqual(without.page);
  expect(withSummary.requests).toEqual(without.requests);
  expect(withSummary.queries).toEqual(without.queries);
  expect(without.rows).toEqual([]);
  expect(without.timeline.series).toEqual([]);
  expect(withSummary.timeline.series.some((s) => s.kind === "events_open")).toBe(false);
  const firstBin = (kind: "sparql" | "gateway_jsonld") =>
    withSummary.timeline.series.find((s) => s.origin === "bus_search" && s.kind === kind)?.bins[0];
  expect(firstBin("sparql")).toEqual([2, 2, 0, 0, 0, 2, 0, 0]);
  expect(firstBin("gateway_jsonld")).toEqual([1, 1, 0, 0, 0, 1, 0, 0]);
  expect(withSummary.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        origin: "codex_delivery",
        operation: "presence",
        cut: "at_observed_head",
      }),
      expect.objectContaining({
        origin: "bus_search",
        operation: "sparql",
        cut: "none",
        started: 2,
        successfulHeaders: 2,
      }),
      expect.objectContaining({
        origin: "bus_search",
        operation: "gateway_jsonld",
        cut: "below_observed_index",
        started: 1,
        successfulHeaders: 1,
      }),
    ])
  );
  const reported = JSON.stringify([withSummary.rows, withSummary.timeline]);
  expect(reported).not.toMatch(/token-marker|query-marker|incarnation-marker|summary:main/);
  expect(reported).not.toContain("txn-meta");
  expect(reported).not.toContain(digest);
});
