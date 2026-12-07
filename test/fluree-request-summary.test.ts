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
import * as Serve from "../src/serve.ts";

const epoch = 1_900_000_000_000;
const recording = () => {
  let now = epoch;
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
  const beforeHeaders = summary.observe("gateway_jsonld", undefined, Effect.never);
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
          .pipe(withRequestOrigin("bus_search"))
      );
      yield* Deferred.await(started);
      yield* summary.observe("show", undefined, response(200));
      yield* summary.observe("info", undefined, response(503));
      yield* Fiber.interrupt(held);
      const crossing = yield* Effect.forkChild(beforeHeaders, { startImmediately: true });
      setNow(epoch + 120_000);
      yield* Fiber.interrupt(crossing);
      yield* summary.observe("write", undefined, response(200));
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
  ]);
  expect(makeRequestSummary(undefined, () => epoch)).toBeUndefined();
  expect(makeRequestSummary(epoch - 1, () => epoch)).toBeUndefined();
  expect(makeRequestSummary(epoch + 24 * 3_600_000, () => epoch)).toBeUndefined();
});

test("counts real concurrent delivery and MCP paths without changing the MCP result", async () => {
  const run = async (enabled: boolean) => {
    const { summary } = recording();
    const presence = Promise.withResolvers<void>();
    const resumeDelivery = Promise.withResolvers<void>();
    const requests: string[] = [];
    const provider = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push([request.method, path].join(" "));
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
        return Response.json([]);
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
          { existingOnly: true, ...(enabled ? { requestSummary: summary } : {}) }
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
      return { page, requests, rows: summary.snapshot().requests };
    } finally {
      resumeDelivery.resolve();
      await client.close();
      await runtime.dispose();
      provider.stop(true);
    }
  };
  const without = await run(false);
  const withSummary = await run(true);
  expect(without.page.isError).not.toBe(true);
  expect(withSummary.page).toEqual(without.page);
  expect(withSummary.requests).toEqual(without.requests);
  expect(without.rows).toEqual([]);
  expect(withSummary.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        origin: "codex_delivery",
        operation: "presence",
        cut: "at_observed_head",
      }),
      expect.objectContaining({
        origin: "bus_search",
        operation: "gateway_jsonld",
        cut: "below_observed_index",
      }),
    ])
  );
  expect(JSON.stringify(withSummary.rows)).not.toMatch(
    /token-marker|query-marker|incarnation-marker|summary:main/
  );
});
