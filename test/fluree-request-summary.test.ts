import { expect, test } from "bun:test";
import { layerFluree, observeRequests } from "@agent-bus/app/ledger";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Ledger, QueryGateway } from "@agent-bus/store/contract";
import { RequestOrigin, withRequestOrigin } from "@agent-bus/store/observation";
import {
  makeRequestSummary,
  type RequestSummary,
} from "@agent-bus/store/providers/fluree/request-summary";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Cause,
  Clock,
  Console,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
} from "effect";
import { FetchHttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { historyPreset } from "../services/bus/src/service/model/policy/query-execution.ts";
import { layerBus } from "./bus-fixture.ts";
import { ledgerReads } from "./query-observations.ts";
import * as Serve from "./serve.ts";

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

test("only an enabled writer starts a reporter and a failed open stops it", async () => {
  const events: string[] = [];
  const lines: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const start = Date.now() + 60_000;
      const open = Effect.gen(function* () {
        expect(yield* observeRequests(undefined)).toBeUndefined();
        expect(yield* observeRequests({ version: 9, start })).toBeUndefined();
        yield* Effect.yieldNow;
        expect(events).toEqual([]);
        expect(yield* observeRequests(start)).toBeDefined();
        yield* Effect.yieldNow;
        expect(events).toEqual(["start"]);
        return yield* Effect.fail("open failed");
      });
      const failure = yield* open.pipe(
        Effect.scoped,
        Effect.provideService(Clock.Clock, {
          ...clock,
          sleep: () =>
            Effect.callback<void>(() => {
              events.push("start");
              return Effect.sync(() => {
                events.push("stop");
              });
            }),
        }),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (line: string) => {
            lines.push(line);
          },
        }),
        Effect.flip
      );
      expect(failure).toBe("open failed");
    })
  );
  expect(events).toEqual(["start", "stop"]);
  expect(lines).toEqual([]);
});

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

const captureReport = async (summary: RequestSummary) => {
  const lines: string[] = [];
  const sink = {
    ...globalThis.console,
    log: (line: string) => {
      lines.push(line);
    },
  };
  await Effect.runPromise(summary.report.pipe(Effect.provideService(Console.Console, sink)));
  expect(lines).toHaveLength(2);
  expect(lines.join("")).not.toMatch(/marker|summary:main|txn-meta/);
  return lines;
};

type WireTuple = [key: number, ...counts: number[]];

const readHistoryReport = (lines: string[], version: 2 | 3) => {
  const [summary, timeline] = lines;
  expect(lines).toHaveLength(2);
  expect(summary).toStartWith("fluree-request-summary-v" + version + " ");
  expect(timeline).toStartWith("fluree-request-timeline-v" + version + " ");
  const requests = JSON.parse(summary!.slice(summary!.indexOf(" ") + 1)) as {
    version: number;
    requests: WireTuple[];
  };
  const detail = JSON.parse(timeline!.slice(timeline!.indexOf(" ") + 1)) as {
    version: number;
    carry: WireTuple[];
    bins: WireTuple[];
  };
  expect(requests.version).toBe(version);
  expect(detail.version).toBe(version);
  return { requests: requests.requests, carry: detail.carry, bins: detail.bins };
};

const foldHistoryOrigins = (tuples: WireTuple[], stride: number) => {
  const totals = new Map<number, number[]>();
  for (const [key, ...counts] of tuples) {
    const origin = Math.floor(key / stride);
    const legacy = [11, 11, 11, 12, 12, 13][origin - 15] ?? origin;
    const folded = legacy * stride + (key % stride);
    const previous = totals.get(folded);
    totals.set(
      folded,
      previous === undefined ? counts : previous.map((count, index) => count + counts[index]!)
    );
  }
  const rows = Array.from(totals, ([key, counts]): WireTuple => [key, ...counts]);
  return rows.sort((a, b) => a[0] - b[0]);
};

test.each([0, 1, 2, 3] as const)("profile %d isolates search errors", async (version) => {
  const http = HttpClientRequest.get("https://provider-marker.invalid");
  for (const origin of ["unclassified", "bus_history_text"] as const) {
    for (const fault of ["open", "rank", "interrupt", "damage", "replacement"] as const) {
      const seen: string[] = [];
      const refusal = new LedgerError({ message: "provider refused marker" });
      let now = epoch;
      const profile = version === 1 ? epoch : { version, start: epoch };
      const summary = makeRequestSummary(profile, () => now);
      expect(summary !== undefined).toBe(version !== 0);
      const attempt = (kind: "show" | "gateway_jsonld", fail: boolean, cancel = false) => {
        const send = fail
          ? Effect.fail(refusal)
          : cancel
            ? Effect.interrupt
            : Effect.succeed(HttpClientResponse.fromWeb(http, new Response(null)));
        const t = kind === "show" ? undefined : 11;
        return summary ? summary.observe(kind, t, send).pipe(Effect.scoped) : send;
      };
      let commit = "first";
      const gateway = QueryGateway.of({
        ...ledgerReads(
          Effect.gen(function* () {
            seen.push(yield* RequestOrigin);
            yield* attempt("show", fault === "open");
            return { head: 11, incarnation: "fixture" };
          }),
          () => Effect.succeed(commit)
        ),
        jsonld: (t, query, _, pinned) =>
          Effect.gen(function* () {
            seen.push(yield* RequestOrigin);
            expect([t, pinned]).toEqual([11, "first"]);
            const ranking = query.groupBy !== undefined;
            yield* attempt(
              "gateway_jsonld",
              ranking && fault === "rank",
              !ranking && fault === "interrupt"
            );
            if (ranking) {
              return [[1, "m1", 1, ["urn:m1"]]];
            }
            if (fault === "replacement") commit = "second";
            return [["urn:m1", 1, "m1", null]];
          }),
        sparql: () => Effect.die("unexpected query"),
      });
      const read = historyPreset({ query: "text-marker" }).pipe(
        Effect.provideService(QueryGateway, gateway)
      );
      const effect = origin === "unclassified" ? read : read.pipe(withRequestOrigin(origin));
      const rank = origin === "unclassified" ? origin : "bus_history_text_rank";
      const fetch = origin === "unclassified" ? origin : "bus_history_text_encodings";
      if (fault === "interrupt") {
        const exit = await Effect.runPromiseExit(effect);
        expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
        expect(seen).toEqual([origin, rank, fetch]);
      } else if (fault === "open" || fault === "rank") {
        expect(await Effect.runPromise(Effect.flip(effect))).toBe(refusal);
        expect(seen).toEqual(fault === "open" ? [origin] : [origin, rank]);
      } else {
        if (fault === "damage") expect(await Effect.runPromise(effect)).toEqual({ messages: [] });
        else
          expect((await Effect.runPromise(Effect.flip(effect))).message).toContain(
            "commit changed"
          );
        expect(seen).toEqual([origin, rank, fetch, origin]);
      }
      if (summary) {
        now += 2_100_000;
        const lines = await captureReport(summary);
        if (version === 2 || version === 3) {
          const { requests, bins } = readHistoryReport(lines, version);
          const sum = (rows: WireTuple[], column: number) =>
            rows.reduce((n, row) => n + row[column]!, 0);
          expect(sum(requests, 1)).toBe(seen.length);
          expect(sum(requests, 4)).toBe(Number(fault === "open" || fault === "rank"));
          expect(sum(requests, 5)).toBe(Number(fault === "interrupt"));
          expect(sum(bins, 7)).toBe(sum(requests, 4));
          expect(sum(bins, 8)).toBe(sum(requests, 5));
        }
      }
    }
  }
});

test("counts history and search phases through MCP without changing responses or provider traffic", async () => {
  const head = 211;
  const savedCut = 207;
  const headDigest = "ab".repeat(32);
  const savedDigest = "cd".repeat(32);
  const metadata = "/v1/fluree/query/summary:main";
  const digestFor = (t: number) => (t === savedCut ? savedDigest : headDigest);
  const textTerm = "preset-query-marker";
  const participant = "codex/sender-marker";
  const savedTerm = "saved-query-marker";
  const emptyTerm = "empty-query-marker";
  const entries = Array.from({ length: 201 }, (_, index) => {
    const t = index + 1;
    const id = "id-marker-" + t;
    const iri = "urn:agent-bus:message:" + id;
    const message = {
      id,
      ts: new Date(epoch + t * 1000).toISOString(),
      from: participant,
      to: ["claude/recipient-marker"],
      kind: "message",
      body: "body-marker",
    };
    return { t, iri, message, row: [t, id, JSON.stringify(message)] };
  });
  const byIri = new Map(entries.map((entry) => [entry.iri, entry]));
  const pair = entries.slice(0, 2);
  const newestPair = [...pair].reverse();
  const newestFirst = [...entries].reverse();

  const run = async (version: 0 | 1 | 2 | 3) => {
    let now = epoch;
    const short = version === 1 ? makeRequestSummary(epoch, () => now) : undefined;
    const measurement =
      version === 2 || version === 3
        ? makeRequestSummary({ version, start: epoch }, () => now)
        : short;
    expect(measurement !== undefined).toBe(version !== 0);
    const presence = Promise.withResolvers<void>();
    const resumeDelivery = Promise.withResolvers<void>();
    const rankArrived = Promise.withResolvers<void>();
    const resumeRank = Promise.withResolvers<void>();
    const requests: Array<{
      method: string;
      path: string;
      authorized: boolean;
      minT: string | null;
      body: string;
    }> = [];
    const probes: number[] = [];
    const reads: Array<[kind: string, pin: string | null]> = [];
    const provider = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const path = decodeURIComponent(url.pathname);
        const minT = request.headers.get("Fluree-Min-T");
        const body = request.method === "POST" ? await request.text() : "";
        requests.push({
          method: request.method,
          path: path + url.search,
          authorized: request.headers.has("Authorization"),
          minT,
          body,
        });
        if (path.includes("/info/")) return Response.json({ ledger: { t: head, "index-t": 209 } });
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
        if (path === metadata) {
          const probe =
            /^SELECT \?commit FROM <txn-meta> WHERE \{ \?commit <https:\/\/ns\.flur\.ee\/db#t> (\d+) \} LIMIT 2$/.exec(
              body
            );
          const t = Number(probe?.[1]);
          if ((t !== head && t !== savedCut) || minT !== null)
            return new Response(null, { status: 400 });
          probes.push(t);
          return Response.json({
            t: head,
            rowCount: 1,
            hasMore: false,
            schema: { "?commit": "uri" },
            rows: [{ "?commit": "fluree:commit:sha256:" + digestFor(t) }],
          });
        }
        if (
          request.method === "POST" &&
          (minT === String(head) || minT === String(savedCut)) &&
          path === metadata + "@commit:" + digestFor(Number(minT))
        ) {
          // Classify provider requests by their query shape. The fixture sees no recorder labels.
          const query = JSON.parse(body) as {
            groupBy?: string[];
            select?: string[];
            selectDistinct?: string[];
            orderBy?: unknown[];
            values?: [string[], unknown[][]];
          };
          const [columns, bindings] = query.values ?? [[], []];
          if (
            query.groupBy?.join(" ") === "?t ?id" &&
            query.select?.includes("(as (max ?score) ?best)") &&
            query.select.includes("(as (collect-distinct ?m) ?subjects)")
          ) {
            const term = bindings[0]?.[columns.indexOf("?q")];
            if (term !== textTerm && term !== savedTerm && term !== emptyTerm)
              return new Response(null, { status: 400 });
            reads.push(["rank " + term, minT]);
            if (term === textTerm) {
              rankArrived.resolve();
              await resumeRank.promise;
            }
            const selected = term === textTerm ? newestFirst : term === savedTerm ? newestPair : [];
            return Response.json(selected.map(({ t, message, iri }) => [t, message.id, t, [iri]]));
          }
          const projection = query.selectDistinct?.join(" ");
          if (projection === "?m ?t ?id ?json" && columns.join(" ") === "?m") {
            reads.push(["selected encodings " + bindings.length, minT]);
            return Response.json(
              bindings.flatMap(([binding]) => {
                const iri = (binding as { "@value": string })["@value"];
                const entry = byIri.get(iri);
                return entry === undefined ? [] : [[iri, ...entry.row]];
              })
            );
          }
          if (projection === "?t ?id ?json") {
            const order = JSON.stringify(query.orderBy);
            if (order === '[["desc","?t"],["desc","?id"]]') {
              reads.push(["backward history", minT]);
              return Response.json(newestPair.map((entry) => entry.row));
            }
            if (order === '["?t","?id"]') {
              reads.push(["forward history", minT]);
              return Response.json(pair.map((entry) => entry.row));
            }
          }
          if (projection === "?requested ?t ?id ?json" && columns.join(" ") === "?m ?requested") {
            reads.push(["exact message", minT]);
            return Response.json([[pair[0]!.message.id, ...pair[0]!.row]]);
          }
        }
        return new Response(null, { status: 404 });
      },
    });
    const socket = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = Number(socket.url.port);
    socket.stop(true);
    const providers = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
    const state = layerBus("summary-fixture").pipe(
      Layer.provideMerge(
        layerFluree(
          { url: provider.url.origin, ledger: "summary:main", token: "token-marker" },
          {
            existingOnly: true,
            ...(measurement === undefined ? {} : { requestSummary: measurement }),
          }
        )
      ),
      Layer.provide(providers)
    );
    const runtime = ManagedRuntime.make(
      Serve.layer({ port, version: "test", codex: "/no-codex-fixture" }).pipe(Layer.provide(state))
    );
    const client = new Client({ name: "request-summary-control", version: "test" });
    const call = async (name: string, args: Record<string, unknown>) => {
      const page = await client.callTool({ name, arguments: args }, undefined, { timeout: 3_000 });
      expect(page.isError).not.toBe(true);
      return page;
    };
    try {
      await runtime.runPromise(Effect.void);
      const startup = Promise.withResolvers<never>();
      const timeout = setTimeout(
        () => startup.reject(new Error("Delivery did not reach the provider.")),
        3_000
      );
      try {
        await Promise.race([presence.promise, startup.promise]);
      } finally {
        clearTimeout(timeout);
      }
      await client.connect(
        new StreamableHTTPClientTransport(new URL("http://127.0.0.1:" + port + "/mcp")),
        { timeout: 3_000 }
      );

      const textPending = call("bus_history", { query: textTerm, participant, limit: 201 });
      await Promise.race([
        rankArrived.promise,
        textPending.then(() => {
          throw new Error("Text history returned before its ranking reached the provider.");
        }),
      ]);
      now = epoch + 15_000;
      const plain = await call("bus_history", { limit: 2 });
      now = epoch + 30_000;
      resumeRank.resolve();
      const text = await textPending;
      const history = await call("bus_run_query", {
        name: "history",
        t: savedCut,
        args: { limit: 2 },
      });
      const searchArgs = { text: savedTerm, limit: 1 };
      const first = await call("bus_run_query", { name: "search", t: savedCut, args: searchArgs });
      const structured = first.structuredContent as
        | { next?: string; selection?: { expiresAt?: string } }
        | undefined;
      const cursor = structured?.next;
      const expiresAt = structured?.selection?.expiresAt;
      if (!cursor || !expiresAt) throw new Error("Saved search did not return its continuation.");
      now = epoch + 45_000;
      const next = await call("bus_run_query", { name: "search", args: searchArgs, cursor });
      now = epoch + 60_000;
      const emptyText = await call("bus_history", { query: emptyTerm });
      const emptySearch = await call("bus_run_query", {
        name: "search",
        t: savedCut,
        args: { text: emptyTerm },
      });
      now = epoch + 75_000;
      const exact = await call("bus_run_query", {
        name: "messages",
        t: savedCut,
        args: { ids: [pair[0]!.message.id] },
      });
      expect(plain.structuredContent).toEqual({ messages: pair.map((entry) => entry.message) });
      expect(text.structuredContent).toEqual({ messages: entries.map((entry) => entry.message) });
      const savedRow = ({ message, t }: (typeof entries)[number]) => ({ ...message, t });
      expect(history.structuredContent).toMatchObject({
        t: savedCut,
        currentHeadT: head,
        rows: pair.map(savedRow),
        complete: true,
      });
      expect(first.structuredContent).toMatchObject({
        t: savedCut,
        rows: [{ ...savedRow(pair[1]!), score: pair[1]!.t }],
        selection: { entries: 2, truncated: false },
        exhausted: false,
      });
      expect(next.structuredContent).toMatchObject({
        t: savedCut,
        rows: [{ ...savedRow(pair[0]!), score: pair[0]!.t }],
        exhausted: true,
      });
      expect(emptyText.structuredContent).toEqual({ messages: [] });
      expect(emptySearch.structuredContent).toMatchObject({
        name: "search",
        t: savedCut,
        currentHeadT: head,
        rows: [],
        exhausted: true,
        complete: false,
      });
      expect(exact.structuredContent).toMatchObject({ rows: [savedRow(pair[0]!)] });

      // Compare the entire MCP result, including its text representation. Retain all cursor
      // fields except the random handle, and remove the wall-clock expiry from comparison.
      expect(cursor).toStartWith("bq1.");
      const position = JSON.parse(Buffer.from(cursor.slice(4), "base64url").toString("utf8")) as {
        s: string;
      };
      expect(position.s).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(Number.isFinite(Date.parse(expiresAt))).toBe(true);
      const normalized =
        "bq1." + Buffer.from(JSON.stringify({ ...position, s: "handle" })).toString("base64url");
      const pages = [plain, text, history, first, next, emptyText, emptySearch, exact].map(
        (page): unknown =>
          JSON.parse(
            JSON.stringify(page).replaceAll(cursor, normalized).replaceAll(expiresAt, "expiry")
          )
      );
      const legacy = short?.snapshot().requests;
      const legacyTimeline = short?.timeline();
      now = epoch + 2_100_000;
      const lines = measurement ? await captureReport(measurement) : [];
      if (measurement) {
        expect(lines.join("")).not.toContain(headDigest);
        expect(lines.join("")).not.toContain(savedDigest);
        expect(lines.join("")).not.toContain(cursor);
        expect(lines.join("")).not.toContain(position.s);
      }
      return { pages, requests: [...requests], probes, reads, legacy, legacyTimeline, lines };
    } finally {
      resumeRank.resolve();
      resumeDelivery.resolve();
      try {
        try {
          await client.close();
        } finally {
          await runtime.dispose();
        }
      } finally {
        provider.stop(true);
      }
    }
  };

  const disabled = await run(0);
  const short = await run(1);
  const older = await run(2);
  const current = await run(3);
  for (const measured of [short, older, current]) {
    expect(measured.pages).toEqual(disabled.pages);
    expect(measured.requests).toEqual(disabled.requests);
  }
  expect(disabled.probes).toEqual([
    head,
    head,
    head,
    head,
    head,
    head,
    savedCut,
    savedCut,
    savedCut,
    savedCut,
    savedCut,
    savedCut,
    head,
    head,
    savedCut,
    savedCut,
    savedCut,
    savedCut,
  ]);
  expect(disabled.reads).toEqual([
    ["rank " + textTerm, String(head)],
    ["backward history", String(head)],
    ["selected encodings 200", String(head)],
    ["selected encodings 1", String(head)],
    ["forward history", String(savedCut)],
    ["rank " + savedTerm, String(savedCut)],
    ["selected encodings 1", String(savedCut)],
    ["selected encodings 1", String(savedCut)],
    ["rank " + emptyTerm, String(head)],
    ["rank " + emptyTerm, String(savedCut)],
    ["exact message", String(savedCut)],
  ]);

  expect(short.legacy).toContainEqual(
    expect.objectContaining({
      origin: "codex_delivery",
      operation: "presence",
      cut: "at_observed_head",
      started: 1,
    })
  );
  expect(short.legacy?.filter(({ operation }) => operation === "gateway_jsonld")).toMatchObject([
    { origin: "bus_history", cut: "at_observed_head", started: 5, successfulHeaders: 5 },
    { origin: "bus_saved_query", cut: "below_observed_index", started: 2, successfulHeaders: 2 },
    { origin: "bus_search", cut: "below_observed_index", started: 4, successfulHeaders: 4 },
  ]);
  const historyBins = short.legacyTimeline?.series.find(
    ({ origin, kind }) => origin === "bus_history" && kind === "gateway_jsonld"
  )?.bins;
  expect(historyBins?.[0]).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  expect(historyBins?.[3]).toEqual([1, 1, 0, 0, 0, 1, 0, 0]);
  expect(historyBins?.[6]).toEqual([2, 3, 0, 0, 0, 3, 0, 0]);
  expect(historyBins?.[12]).toEqual([1, 1, 0, 0, 0, 1, 0, 0]);
  expect(short.legacyTimeline?.series.some((s) => s.kind === "events_open")).toBe(false);
  const continuation = (kind: "sparql" | "gateway_jsonld") =>
    short.legacyTimeline?.series.find((s) => s.origin === "bus_search" && s.kind === kind)?.bins[9];
  expect(continuation("sparql")).toEqual([2, 2, 0, 0, 0, 2, 0, 0]);
  expect(continuation("gateway_jsonld")).toEqual([1, 1, 0, 0, 0, 1, 0, 0]);

  const v2 = readHistoryReport(older.lines, 2);
  const v3 = readHistoryReport(current.lines, 3);
  // Saved continuation at 45 s. It checks the commit twice and reads the page once.
  expect(v2.bins).toContainEqual([40183, 2, 2, 0, 0, 0, 2, 0, 0]);
  expect(v2.bins).toContainEqual([39763, 1, 1, 0, 0, 0, 1, 0, 0]);
  const requestStride = 15 * 5;
  const seriesStride = 23;
  const binStride = seriesStride * 140;
  const fromMcp =
    (stride: number) =>
    ([key]: WireTuple) =>
      key >= 11 * stride;
  expect(v2.requests.filter(fromMcp(requestStride))).toEqual(
    foldHistoryOrigins(v3.requests.filter(fromMcp(requestStride)), requestStride)
  );
  expect(v2.bins.filter(fromMcp(binStride))).toEqual(
    foldHistoryOrigins(v3.bins.filter(fromMcp(binStride)), binStride)
  );
  expect(v3.carry.filter(fromMcp(seriesStride))).toEqual([]);

  // These ordinals are from the wire contract. The provider oracle above uses the HTTP requests.
  const successful = (origin: number, op: number, cut: number, n: number, ms = 0): WireTuple => [
    origin * requestStride + op * 5 + cut,
    n,
    n,
    0,
    0,
    0,
    ms,
  ];
  const metadataRows = (origin: number, pinReads: number, headReads = 0) => [
    ...(headReads === 0 ? [] : [successful(origin, 0, 0, headReads)]),
    successful(origin, 1, 0, pinReads),
  ];
  const lookup = (origin: number, count: number) => successful(origin, 13, 0, count);
  expect(v3.requests.filter(fromMcp(requestStride))).toEqual([
    ...metadataRows(11, 2, 1),
    successful(11, 10, 4, 1),
    lookup(11, 2),
    ...metadataRows(12, 6),
    lookup(12, 6),
    ...metadataRows(13, 2),
    successful(13, 10, 2, 1),
    lookup(13, 2),
    ...metadataRows(15, 6, 2),
    lookup(15, 6),
    successful(16, 10, 4, 2, 30_000),
    successful(17, 10, 4, 2),
    successful(18, 10, 2, 2),
    successful(19, 10, 2, 2),
    ...metadataRows(20, 2),
    successful(20, 10, 2, 1),
    lookup(20, 2),
  ]);

  const gateway = (origin: number, bin: number) => origin * binStride + 8 * 140 + bin;
  const gatewayBins = v3.bins.filter(
    ([key]) => key >= 11 * binStride && Math.floor(key / 140) % seriesStride === 8
  );
  expect(gatewayBins).toEqual([
    [gateway(11, 1), 1, 1, 0, 0, 0, 1, 0, 0],
    [gateway(13, 5), 1, 1, 0, 0, 0, 1, 0, 0],
    [gateway(16, 0), 1, 0, 0, 0, 0, 0, 0, 0],
    [gateway(16, 2), 0, 1, 0, 0, 0, 1, 0, 0],
    [gateway(16, 4), 1, 1, 0, 0, 0, 1, 0, 0],
    [gateway(17, 2), 2, 2, 0, 0, 0, 2, 0, 0],
    [gateway(18, 2), 1, 1, 0, 0, 0, 1, 0, 0],
    [gateway(18, 4), 1, 1, 0, 0, 0, 1, 0, 0],
    [gateway(19, 2), 1, 1, 0, 0, 0, 1, 0, 0],
    [gateway(19, 3), 1, 1, 0, 0, 0, 1, 0, 0],
    [gateway(20, 2), 1, 1, 0, 0, 0, 1, 0, 0],
  ]);
});
