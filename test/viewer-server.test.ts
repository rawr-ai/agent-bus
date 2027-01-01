import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import type { Pages } from "@agent-bus/pages/contract";
import { connect } from "@agent-bus/pages/providers/loopback";
import { createClient } from "@agent-bus/viewer/client";
import type { ViewerClient } from "@agent-bus/viewer-contract/rpc";
import { createORPCClient, ORPCError, ResponseError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { Context, Effect, Exit, Layer, Option, Schema, Scope, Semaphore } from "effect";
import { ViewerPortInUse } from "../apps/viewer/src/port.ts";
import { createViewer } from "../apps/viewer/web.ts";
import { failureFromStatus } from "../plugins/web/app/viewer/src/browser/observation-resource.ts";
import { borrowed } from "./viewer-pages.ts";
import { MAX_MESSAGE_BYTES, ObservationReader, readerLayer } from "./viewer-reader.ts";

const marker = "private-fixture-value-never-disclosed";
const LEDGER = "fixture-ledger";
const AT = 9;
const message = {
  t: 5,
  id: "fixture-message",
  ts: "2026-11-01T12:00:00.000Z",
  from: "fixture/a",
  to: ["#fixture", "*"],
  kind: "message",
  body: "Synthetic <script>text</script>",
  origin: { host: "fixture", cwd: "/fixture", repo: "fixture", branch: "main", session: marker },
  session: marker,
};
const peer = {
  address: "fixture/a",
  runtime: "claude",
  status: "joined",
  topics: ["fixture"],
  t: 3,
  session: marker,
};
/** A bus_run_query result page at AT, exhausted unless overridden. */
const envelope = (name: string, rows: unknown, extra: Record<string, unknown> = {}) => ({
  name,
  catalogueVersion: 1,
  ledger: LEDGER,
  t: AT,
  unit: "entry",
  args: {},
  rows,
  damage: "checked",
  damaged: 0,
  damagedTotal: 0,
  exhausted: true,
  complete: true,
  note: "note",
  session: marker,
  ...extra,
});
const QueryCallSchema = Schema.Struct({
  name: Schema.String,
  args: Schema.Record(Schema.String, Schema.Unknown),
  t: Schema.optionalKey(Schema.Number),
  cursor: Schema.optionalKey(Schema.String),
});
const RequestSchema = Schema.Struct({
  id: Schema.Number,
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
const CallSchema = Schema.Struct({
  name: Schema.String,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
});

const setup = async (timeoutMillis = 1_000, maxPageBytes?: number) => {
  let firstHistoryPage: unknown;
  const methods: string[] = [];
  const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  const capturedHeaders: Array<Headers> = [];
  let mode:
    | "normal"
    | "tool-error"
    | "outage"
    | "hang"
    | "oversized"
    | "malformed"
    | "quarantine"
    | "paged"
    | "endless"
    | "other-ledger"
    | "no-query-tool"
    | "gated"
    | "sized" = "normal";
  let peersFail = false;
  /** The exact response body size, in bytes, that "sized" answers every call with. */
  let sizedBytes = 0;
  let remoteAborts = 0;
  const release = new Set<() => void>();
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      capturedHeaders.push(request.headers);
      const input = Schema.decodeUnknownSync(RequestSchema)(await request.json());
      methods.push(input.method);
      const respond = (result: unknown) => Response.json({ jsonrpc: "2.0", id: input.id, result });
      if (mode === "outage") return new Response(marker, { status: 503 });
      if (input.method === "server/discover") {
        return respond({
          supportedVersions: ["2026-07-28"],
          capabilities: { tools: {} },
          ttlMs: 0,
          cacheScope: "private",
        });
      }
      if (input.method === "tools/list") {
        return respond({
          ttlMs: 0,
          cacheScope: "private",
          tools: (mode === "no-query-tool"
            ? ["bus_history", "bus_peers", "bus_publish"]
            : [
                "bus_peers",
                "bus_history",
                "bus_queries",
                "bus_run_query",
                "bus_query",
                "bus_publish",
              ]
          ).map((name) => ({
            name,
            inputSchema: {
              type: "object",
              properties:
                name === "bus_run_query" && maxPageBytes !== undefined
                  ? { maxPageBytes: { type: "integer", maximum: maxPageBytes } }
                  : {},
            },
          })),
        });
      }
      if (input.method !== "tools/call") return new Response("Unexpected method", { status: 400 });
      const call = Schema.decodeUnknownSync(CallSchema)(input.params);
      calls.push(call);
      if (mode === "hang" || mode === "gated") {
        await new Promise<void>((resolve) => {
          const finish = () => {
            release.delete(finish);
            resolve();
          };
          release.add(finish);
          request.signal.addEventListener(
            "abort",
            () => {
              remoteAborts++;
              finish();
            },
            { once: true }
          );
        });
      }
      const query = Schema.decodeUnknownSync(QueryCallSchema)(call.arguments);
      if (query.name === "history" && query.cursor === undefined && firstHistoryPage !== undefined)
        return respond({ content: [], structuredContent: firstHistoryPage });
      if (mode === "gated") {
        // Two pages, each held until the test releases it: the first leads on to the second.
        const first = query.cursor === undefined;
        return respond({
          content: [],
          structuredContent: envelope(
            query.name,
            [first ? message : { ...message, id: "second-page" }],
            first ? { exhausted: false, complete: false, next: "page-2" } : {}
          ),
        });
      }
      if (mode === "sized") {
        // A page padded with trailing JSON whitespace to exactly sizedBytes; "€" makes the
        // count bytes, not characters.
        const json = JSON.stringify({
          jsonrpc: "2.0",
          id: input.id,
          result: {
            content: [],
            structuredContent: envelope(query.name, [{ ...message, body: "€ sized" }]),
          },
        });
        const pad = sizedBytes - Buffer.byteLength(json);
        if (pad < 0) throw new Error("sized page is larger than its target");
        return new Response(json + " ".repeat(pad), {
          headers: { "content-type": "application/json" },
        });
      }
      if (mode === "tool-error" || (peersFail && query.name === "peers")) {
        return respond({ isError: true, content: [{ type: "text", text: marker }] });
      }
      if (mode === "oversized") {
        return respond({
          content: [],
          structuredContent: envelope(query.name, [
            { ...message, body: "x".repeat(MAX_MESSAGE_BYTES + 1) },
          ]),
        });
      }
      const open = (next: string, extra: Record<string, unknown> = {}) => ({
        exhausted: false,
        complete: false,
        next,
        ...extra,
      });
      const data =
        mode === "malformed"
          ? { messages: "invalid", peers: "invalid", rows: "invalid" }
          : mode === "other-ledger"
            ? envelope(query.name, [], { ledger: "replaced", missingReplyTargets: [] })
            : mode === "endless"
              ? envelope(query.name, [], open(`c${calls.length}`))
              : mode === "paged" && query.cursor === undefined
                ? envelope(query.name, [], open("c1", { damaged: 1, damagedTotal: 1 }))
                : mode === "paged"
                  ? envelope(query.name, [message], { damagedTotal: 1, complete: false })
                  : query.name === "peers"
                    ? envelope("peers", [peer], { unit: "address" })
                    : query.name === "thread"
                      ? envelope("thread", [message], {
                          t: query.t ?? AT,
                          missingReplyTargets: ["gone"],
                        })
                      : envelope(
                          query.name,
                          mode === "quarantine"
                            ? [
                                message,
                                { ...message, body: "duplicate" },
                                { ...message, id: "valid" },
                                { ...message, id: "presence", kind: "presence" },
                              ]
                            : [message],
                          query.name === "search" ? { complete: false } : {}
                        );
      return respond({ content: [], structuredContent: data });
    },
  });
  const viewer = await createViewer({
    port: 0,
    busPort: upstream.port ?? 0,
    timeoutMillis,
    assets: new Map([
      [
        "/",
        {
          body: new TextEncoder().encode("<!doctype html><title>Fixture</title>"),
          contentType: "text/html",
        },
      ],
    ]),
  }).catch(async (error: unknown) => {
    await upstream.stop(true);
    throw error;
  });
  const client: ViewerClient = createORPCClient(
    new RPCLink({ origin: viewer.url.origin, url: "/rpc" })
  );
  const direct = (path: string, options: RequestInit = {}) => {
    const headers = new Headers(options.headers);
    if (!headers.has("host")) headers.set("host", viewer.url.host);
    return viewer.fetch(new Request(new URL(path, viewer.url).href, { ...options, headers }));
  };
  return {
    viewer,
    client,
    direct,
    busPort: upstream.port ?? 0,
    calls,
    methods,
    capturedHeaders,
    mode: (value: typeof mode) => {
      mode = value;
    },
    firstHistoryPage: (page: unknown) => {
      firstHistoryPage = page;
    },
    failPeers: () => {
      peersFail = true;
    },
    size: (bytes: number) => {
      sizedBytes = bytes;
    },
    abortCount: () => remoteAborts,
    release: () => {
      for (const finish of release) finish();
    },
    close: async () => {
      try {
        await viewer.close();
      } finally {
        for (const finish of release) finish();
        await upstream.stop(true);
      }
    },
  };
};

const post = (input: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ json: input }),
});

test("viewer calls only fixed modern public tools and explicitly projects nested fields", async () => {
  const fixture = await setup(1_000, 65_536);
  try {
    const history = await fixture.client.history({ limit: 50 });
    const peers = await fixture.client.peers({});
    expect(history.messages[0]?.id).toBe(message.id);
    expect(history.criteria).toEqual({ limit: 50 });
    expect(history.omitted).toBe(0);
    expect(peers.peers[0]?.address).toBe(peer.address);
    expect(Number.isFinite(Date.parse(history.observedAt))).toBe(true);
    expect(Number.isFinite(Date.parse(peers.observedAt))).toBe(true);
    expect(JSON.stringify({ history, peers })).not.toContain(marker);
    expect(history.snapshot).toEqual({ ledger: LEDGER, t: AT });
    expect(history.window).toBe("all");
    expect(peers.snapshot).toEqual({ ledger: LEDGER, t: AT });
    expect(fixture.calls).toEqual([
      {
        name: "bus_run_query",
        arguments: { name: "history", args: { direction: "backward", limit: 50 } },
      },
      { name: "bus_run_query", arguments: { name: "peers", args: { limit: 500 } } },
    ]);
    // One client and its discovered tools serve every read.
    expect(fixture.methods).toEqual(["server/discover", "tools/list", "tools/call", "tools/call"]);
    await fixture.client.history({ limit: 50 });
    expect(fixture.methods.slice(4)).toEqual(["tools/call"]);
    expect(
      fixture.capturedHeaders.every(
        (headers) => headers.get("mcp-protocol-version") === "2026-07-28"
      )
    ).toBe(true);
    expect(
      fixture.capturedHeaders.every(
        (headers) => !headers.has("mcp-session-id") && !headers.has("origin")
      )
    ).toBe(true);
  } finally {
    await fixture.close();
  }
});

test("a capable tool keeps peer and pinned reads on ordinary pages", async () => {
  const fixture = await setup(1_000, 524_288);
  try {
    await fixture.client.peers({});
    const criteria = { kinds: ["message"], direction: "forward" } as const;
    const reference = {
      name: "history",
      catalogueVersion: 1,
      ledger: LEDGER,
      t: AT,
      criteria,
    } as const;
    const args = { ...criteria, limit: 200 };
    fixture.firstHistoryPage(envelope("history", [message], { args }));
    await fixture.client.investigationPage({ reference });
    expect(fixture.calls.map((call) => call.arguments)).toEqual([
      { name: "peers", args: { limit: 500 } },
      { name: "history", args, t: AT },
    ]);
  } finally {
    await fixture.close();
  }
});

// Pad the logical page, independent of JSON-RPC framing and HTTP whitespace.
// A multibyte note makes character counting accept the over-budget cases.
function historyBytes(bytes: number, rows: unknown[], extra: Record<string, unknown>) {
  const page = envelope("history", rows, { ...extra, note: "€" });
  return { ...page, note: "€" + "x".repeat(bytes - Buffer.byteLength(JSON.stringify(page))) };
}

test("one large page can finish the window without claiming coverage past the cut", async () => {
  const fixture = await setup(2_000, 524_288);
  const older = { ...message, id: "older", t: 4 };
  const more = { complete: false, exhausted: false, next: "more", currentHeadT: AT + 1 };
  try {
    fixture.firstHistoryPage(historyBytes(524_288, [message, older], more));
    const latest = await fixture.client.history({ limit: 2 });
    expect(latest.messages.map((item) => item.id)).toEqual(["older", message.id]);
    expect(latest).toMatchObject({
      snapshot: { ledger: LEDGER, t: AT, currentHeadT: AT + 1 },
      window: "latest",
      complete: false,
      damaged: 0,
      omitted: 0,
    });
    expect(fixture.calls).toEqual([
      {
        name: "bus_run_query",
        arguments: {
          name: "history",
          args: { direction: "backward", limit: 2 },
          maxPageBytes: 524_288,
        },
      },
    ]);

    fixture.firstHistoryPage(historyBytes(524_288, [message, older, older], {}));
    const all = await fixture.client.history({ limit: 200 });
    expect(all).toMatchObject({ window: "all", complete: true, omitted: 2 });
    expect(all.messages.map((item) => item.id)).toEqual([message.id]);
    fixture.firstHistoryPage(historyBytes(524_289, [message], {}));
    await expect(fixture.client.history({ limit: 200 })).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    expect(fixture.calls).toHaveLength(3);
  } finally {
    await fixture.close();
  }
});

test("exact submitted criteria are forwarded without inbox/topic expansion", async () => {
  const fixture = await setup(1_000, 524_288);
  try {
    await fixture.client.history({ limit: 200, query: "adapter", participant: "#Exact" });
    await fixture.client.history({ limit: 7, participant: "#Exact" });
    expect(fixture.calls).toEqual([
      {
        name: "bus_run_query",
        arguments: {
          name: "search",
          args: { participants: ["#Exact"], text: "adapter", limit: 200 },
        },
      },
      {
        name: "bus_run_query",
        arguments: {
          name: "history",
          args: { participants: ["#Exact"], direction: "backward", limit: 7 },
        },
      },
    ]);
  } finally {
    await fixture.close();
  }
});

test("a window follows ordinary continuations at one commit and stops at its call and byte bounds", async () => {
  const fixture = await setup(2_000, 524_288);
  const more = { complete: false, exhausted: false, next: "c1", damaged: 1, damagedTotal: 1 };
  try {
    fixture.mode("paged");
    fixture.firstHistoryPage(historyBytes(65_536, [], more));
    const paged = await fixture.client.history({ limit: 50 });
    expect(paged.messages.map((item) => item.id)).toEqual([message.id]);
    expect(paged).toMatchObject({
      snapshot: { ledger: LEDGER, t: AT },
      window: "readable",
      complete: false,
      damaged: 1,
      omitted: 0,
    });
    const args = { direction: "backward", limit: 50 };
    expect(fixture.calls).toEqual([
      { name: "bus_run_query", arguments: { name: "history", args, maxPageBytes: 524_288 } },
      { name: "bus_run_query", arguments: { name: "history", args, cursor: "c1" } },
    ]);
    // A bus that never finishes is read for at most eight pages, and never called all.
    fixture.firstHistoryPage(undefined);
    fixture.mode("endless");
    const endless = await fixture.client.history({ limit: 50 });
    expect(fixture.calls).toHaveLength(2 + 8);
    expect(endless.window).toBe("latest");
    expect(endless.messages).toEqual([]);
    // An oversized short page may not spend the allowance and then keep paging.
    fixture.firstHistoryPage(historyBytes(65_537, [message], more));
    const response = await fixture.direct("/rpc/history", post({ limit: 50 }));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(marker);
    expect(fixture.calls).toHaveLength(2 + 8 + 1);
  } finally {
    await fixture.close();
  }
});

test("a thread is read at the requested commit and refused from another ledger", async () => {
  const fixture = await setup(1_000, 524_288);
  try {
    const tree = await fixture.client.thread({ id: message.id, ledger: LEDGER, t: 7 });
    expect(tree.snapshot).toEqual({ ledger: LEDGER, t: 7 });
    expect(tree.missingReplyTargets).toEqual(["gone"]);
    expect(tree.messages.map((item) => item.id)).toEqual([message.id]);
    expect(JSON.stringify(tree)).not.toContain(marker);
    expect(fixture.calls).toEqual([
      {
        name: "bus_run_query",
        arguments: { name: "thread", args: { id: message.id, limit: 200 }, t: 7 },
      },
    ]);
    fixture.mode("other-ledger");
    const refused = await fixture.direct(
      "/rpc/thread",
      post({ id: message.id, ledger: LEDGER, t: 7 })
    );
    expect(refused.status).toBe(503);
    expect(await refused.text()).not.toContain(marker);
  } finally {
    await fixture.close();
  }
});

test("all duplicate IDs and invalid kinds are visibly quarantined", async () => {
  const fixture = await setup();
  fixture.mode("quarantine");
  try {
    const observation = await fixture.client.history({ limit: 50 });
    expect(observation.messages.map((item) => item.id)).toEqual(["valid"]);
    expect(observation.omitted).toBe(3);
  } finally {
    await fixture.close();
  }
});

test("host, origin, paths, methods, media, bytes and schema bounds refuse before upstream", async () => {
  const fixture = await setup();
  try {
    expect((await fixture.direct("/", { headers: { host: "rebound.invalid" } })).status).toBe(403);
    for (const origin of ["null", "http://hostile.invalid", "http://localhost:4317"]) {
      expect((await fixture.direct("/", { headers: { origin } })).status).toBe(403);
      expect(
        (
          await fixture.direct("/rpc/history", {
            ...post({ limit: 50 }),
            headers: { "content-type": "application/json", origin },
          })
        ).status
      ).toBe(403);
    }
    for (const path of [
      "/rpc/bus_read",
      "/rpc/bus_query",
      "/rpc/bus_run_query",
      "/rpc/bus_publish",
      "/rpc/history/",
      "/rpc-other/history",
      "/server/main.ts",
      "/%2e%2e/package.json",
      "/rpc/history?tool=bus_publish",
    ]) {
      expect((await fixture.direct(path, post({ limit: 50 }))).status).toBe(404);
    }
    expect((await fixture.direct("/rpc/history")).status).toBe(405);
    expect((await fixture.direct("/rpc/history", { method: "POST", body: "{}" })).status).toBe(415);
    expect(
      (await fixture.direct("/rpc/history", { ...post({ limit: 50 }), body: "x".repeat(4097) }))
        .status
    ).toBe(413);
    for (const input of [
      { limit: 0 },
      { limit: 201 },
      { limit: 1.5 },
      { limit: 50, tool: "bus_read" },
      { limit: 50, query: "x".repeat(257) },
      { limit: 50, participant: "x".repeat(513) },
    ]) {
      expect((await fixture.direct("/rpc/history", post(input))).status).toBe(400);
    }
    expect((await fixture.direct("/rpc/peers", post({ session: marker }))).status).toBe(400);
    for (const input of [
      {},
      { id: "", ledger: LEDGER, t: 1 },
      { id: "x", ledger: LEDGER, t: 0 },
      { id: "x", ledger: LEDGER, t: 1.5 },
      { id: "x", t: 1 },
      { id: "x", ledger: LEDGER, t: 1, name: "history" },
      { id: "x".repeat(513), ledger: LEDGER, t: 1 },
    ]) {
      expect((await fixture.direct("/rpc/thread", post(input))).status).toBe(400);
    }
    expect(fixture.calls).toEqual([]);
    expect(fixture.methods).toEqual([]);
    const asset = await fixture.direct("/", { headers: { origin: fixture.viewer.url.origin } });
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("<title>Fixture</title>");
    expect(asset.headers.has("access-control-allow-origin")).toBe(false);
    expect(asset.headers.get("content-security-policy")).toContain("form-action 'none'");
  } finally {
    await fixture.close();
  }
});

test("tool, transport, invalid-root and byte-cap failures are safe and independently recoverable", async () => {
  const fixture = await setup();
  try {
    for (const mode of ["tool-error", "outage", "malformed", "oversized"] as const) {
      fixture.mode(mode);
      const response = await fixture.direct("/rpc/history", post({ limit: 50 }));
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain(marker);
    }
    fixture.mode("normal");
    fixture.failPeers();
    await expect(fixture.client.peers({})).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
    expect((await fixture.client.history({ limit: 50 })).messages).toHaveLength(1);
  } finally {
    await fixture.close();
  }
});

test("a failed discovery is not kept, and a missing tool is discovered again", async () => {
  const fixture = await setup();
  try {
    fixture.mode("outage");
    const outage = fixture.client.history({ limit: 50 });
    await expect(outage).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      cause: { response: { status: 503 } },
    });
    // The browser labels this rejection as unavailability, not a timeout.
    expect(await outage.catch(failureFromStatus)).toBe("unavailable");
    // A bus without bus_run_query (an older deployment) is unavailable, not called another way.
    fixture.mode("no-query-tool");
    await expect(fixture.client.peers({})).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
      cause: { response: { status: 503 } },
    });
    fixture.mode("normal");
    expect((await fixture.client.peers({})).peers).toHaveLength(1);
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.methods).toEqual([
      "server/discover",
      "server/discover",
      "tools/list",
      "server/discover",
      "tools/list",
      "tools/call",
    ]);
  } finally {
    await fixture.close();
  }
});

/** Objects still reachable after full collections: what a long-running reader keeps. */
const liveObjects = () => {
  Bun.gc(true);
  Bun.gc(true);
  return heapStats().objectCount;
};

test("a client without the query tool is released, and the next read discovers again", async () => {
  const fixture = await setup();
  const scope = Scope.makeUnsafe();
  try {
    const reader = await Effect.runPromise(
      Layer.buildWithScope(readerLayer({ busPort: fixture.busPort }), scope).pipe(
        Effect.map((context) => Context.get(context, ObservationReader))
      )
    );
    const read = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.exit(effect));
    // Each peers read discovers a client without bus_run_query, which that read then supersedes.
    fixture.mode("no-query-tool");
    const failPeers = async (reads: number) => {
      for (let attempt = 0; attempt < reads; attempt++) {
        expect(Exit.isFailure(await read(reader.peers()))).toBe(true);
      }
    };
    await failPeers(50);
    const before = liveObjects();
    await failPeers(200);
    expect(fixture.methods.filter((method) => method === "server/discover")).toHaveLength(250);
    // A retained client keeps about 300 objects alive; this bound admits only fixture records.
    expect((liveObjects() - before) / 200).toBeLessThan(50);

    // The next read discovers a current client.
    fixture.mode("normal");
    const discovered = fixture.methods.length;
    expect(Exit.isSuccess(await read(reader.peers()))).toBe(true);
    expect(fixture.methods.slice(discovered)).toEqual([
      "server/discover",
      "tools/list",
      "tools/call",
    ]);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.close();
  }
});

test("whole-operation deadline and real client cancellation close upstream work", async () => {
  const fixture = await setup(100);
  fixture.mode("hang");
  try {
    const deadline = fixture.client.history({ limit: 50 });
    const error = await deadline.catch((cause: unknown) => cause);
    const reply = error instanceof ORPCError ? error.cause : error;
    expect(reply).toBeInstanceOf(ResponseError);
    expect(reply).toMatchObject({ response: { status: 504 } });
    // The browser labels this rejection as a timeout, not as unavailability.
    expect(await deadline.catch(failureFromStatus)).toBe("timeout");
    const controller = new AbortController();
    const pending = fixture.client
      .history({ limit: 50 }, { signal: controller.signal })
      .catch(() => undefined);
    while (fixture.calls.length < 2) await Bun.sleep(2);
    controller.abort();
    await pending;
    for (let attempt = 0; attempt < 100 && fixture.abortCount() < 2; attempt++) await Bun.sleep(2);
    expect(fixture.abortCount()).toBe(2);
  } finally {
    await fixture.close();
  }
});

/** Waits, within a bound, until the upstream has received `count` tool calls. */
const callsReach = async (fixture: Awaited<ReturnType<typeof setup>>, count: number) => {
  for (let attempt = 0; attempt < 500 && fixture.calls.length < count; attempt++)
    await Bun.sleep(2);
  return fixture.calls.length;
};

/**
 * Eight concurrent reads all reach the upstream only if every earlier read returned its permit
 * (and, through the host, its active-request slot).
 */
const permitsReturned = async (
  fixture: Awaited<ReturnType<typeof setup>>,
  read: () => Promise<unknown> = () => fixture.client.history({ limit: 50 })
) => {
  const before = fixture.calls.length;
  fixture.mode("hang");
  const pending = Array.from({ length: 8 }, read);
  const reached = (await callsReach(fixture, before + 8)) - before;
  fixture.release();
  await Promise.allSettled(pending);
  return reached;
};

/** The reader alone, without the host's own request deadline in front of it. */
const readerFor = (
  fixture: Awaited<ReturnType<typeof setup>>,
  scope: Scope.Closeable,
  timeoutMillis?: number
) =>
  Effect.runPromise(
    Layer.buildWithScope(
      readerLayer({
        busPort: fixture.busPort,
        ...(timeoutMillis === undefined ? {} : { timeoutMillis }),
      }),
      scope
    ).pipe(Effect.map((context) => Context.get(context, ObservationReader)))
  );

test("the deadline covers the whole traversal: two pages each within it fail together", async () => {
  // Each page is answered well inside the 600 ms deadline; only their sum crosses it.
  const fixture = await setup();
  const scope = Scope.makeUnsafe();
  try {
    const reader = await readerFor(fixture, scope, 600);
    const history = () => Effect.runPromise(Effect.exit(reader.history({ limit: 50 })));
    fixture.mode("gated");
    const answer = async (holdMillis: number, page: number) => {
      await callsReach(fixture, page);
      await Bun.sleep(holdMillis);
      fixture.release();
    };
    // Control: two pages of 150 ms read within the deadline.
    const quick = history();
    await answer(150, 1);
    await answer(150, 2);
    const observed = await quick;
    expect(Exit.isSuccess(observed) && observed.value.messages.map((item) => item.id)).toEqual([
      "fixture-message",
      "second-page",
    ]);

    // Page 1 at 400 ms, page 2 held 400 ms more: neither alone reaches 600 ms, together they do.
    const slow = history();
    await answer(400, 3);
    await answer(400, 4);
    const failed = await slow;
    expect(Exit.isFailure(failed) && JSON.stringify(failed.cause)).toContain("ObservationTimeout");
    // The deadline aborted page 2 upstream and started no third page.
    expect(fixture.abortCount()).toBe(1);
    expect(fixture.calls).toHaveLength(4);
    expect(await permitsReturned(fixture, history)).toBe(8);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.close();
  }
});

test("cancelling a read during its second page aborts that page, starts no third and frees its permit", async () => {
  const fixture = await setup(5_000);
  fixture.mode("gated");
  try {
    const controller = new AbortController();
    const pending = fixture.client.history({ limit: 50 }, { signal: controller.signal }).then(
      () => "observed",
      () => "cancelled"
    );
    await callsReach(fixture, 1);
    fixture.release();
    await callsReach(fixture, 2);
    controller.abort();
    expect(await pending).toBe("cancelled");
    for (let attempt = 0; attempt < 250 && fixture.abortCount() < 1; attempt++) await Bun.sleep(2);
    expect(fixture.abortCount()).toBe(1);
    expect(fixture.calls.map((call) => call.arguments.cursor)).toEqual([undefined, "page-2"]);
    expect(await permitsReturned(fixture)).toBe(8);
  } finally {
    await fixture.close();
  }
});

test("the viewer service distinguishes cancellation and timeout from failed cleanup", async () => {
  const permits = Semaphore.makeUnsafe(1);
  const probe = permits.withPermitsIfAvailable(1)(Effect.void);
  const invoke = (runQuery: Pages["runQuery"], timeout = 5000, signal?: AbortSignal) =>
    createClient({ deps: { pages: { permits, timeout, runQuery } } }).observations.peers(
      {},
      signal ? { signal } : {}
    );
  const defect = Effect.die(new Error("private upstream detail"));
  await expect(invoke(() => Effect.interrupt)).rejects.toMatchObject({
    code: "OBSERVATION_CANCELLED",
  });
  await expect(invoke(() => Effect.never, 10)).rejects.toMatchObject({
    code: "OBSERVATION_TIMEOUT",
  });
  await expect(invoke(() => Effect.ensuring(Effect.never, defect), 10)).rejects.toMatchObject({
    message: "Observation failed",
  });

  for (const failed of [false, true]) {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    let heldDuringCleanup = false;
    const read = invoke(
      () =>
        Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.flatMap(probe, (available) => {
              heldDuringCleanup = Option.isNone(available);
              return failed ? defect : Effect.void;
            })
          );
          entered.resolve();
          return yield* Effect.never;
        }),
      5000,
      controller.signal
    );
    await entered.promise;
    controller.abort();
    if (failed) await expect(read).rejects.toMatchObject({ message: "Observation failed" });
    else await expect(read).rejects.toMatchObject({ code: "OBSERVATION_CANCELLED" });
    expect(heldDuringCleanup).toBe(true);
    expect(Option.isSome(await Effect.runPromise(probe))).toBe(true);
  }
});

test("the mounted viewer reports a pure interruption as 499 and failed cleanup as a safe 500", async () => {
  let failCleanup = false;
  const viewer = await createViewer({
    port: 0,
    busPort: 1,
    assets: new Map(),
    pages: borrowed({
      permits: Semaphore.makeUnsafe(1),
      timeout: 5000,
      runQuery: () =>
        Effect.gen(function* () {
          if (failCleanup) yield* Effect.addFinalizer(() => Effect.die(new Error(marker)));
          return yield* Effect.interrupt;
        }),
    }),
  });
  try {
    // Keep the browser connected to see what the server returns after the read interrupts.
    const client: ViewerClient = createORPCClient(
      new RPCLink({ origin: viewer.url.origin, url: "/rpc" })
    );
    const cancelled = await client.peers({}).catch((error: unknown) => error);
    expect(cancelled).toMatchObject({ code: "OBSERVATION_CANCELLED", defined: true });
    failCleanup = true;
    const response = await fetch(new URL("/rpc/peers", viewer.url), post({}));
    const body = await response.text();
    expect(response.status).toBe(500);
    expect(body).not.toContain(marker);
    expect(body).not.toContain("OBSERVATION_CANCELLED");
    expect(cancelled).toMatchObject({ cause: { response: { status: 499 } } });
  } finally {
    await viewer.close();
  }
});

test("cancelling page two frees a shared viewer permit for a direct Habitat read", async () => {
  const fixture = await setup(5000);
  const scope = await Effect.runPromise(Scope.make());
  let viewer: Awaited<ReturnType<typeof createViewer>> | undefined;
  const controller = new AbortController();
  try {
    const options = { busPort: fixture.busPort, timeoutMillis: 5000 };
    const pages = await Effect.runPromise(
      connect(options).pipe(Effect.provideService(Scope.Scope, scope))
    );
    viewer = await createViewer({
      ...options,
      port: 0,
      assets: new Map(),
      pages: borrowed(pages),
    });
    const browser: ViewerClient = createORPCClient(
      new RPCLink({ origin: viewer.url.origin, url: "/rpc" })
    );

    fixture.mode("gated");
    const paged = browser.history({ limit: 50 }, { signal: controller.signal }).then(
      () => "observed",
      () => "cancelled"
    );
    expect(await callsReach(fixture, 1)).toBe(1);
    fixture.release();
    expect(await callsReach(fixture, 2)).toBe(2);
    const args = { direction: "backward", limit: 50 };
    expect(fixture.calls[1]).toEqual({
      name: "bus_run_query",
      arguments: { name: "history", args, cursor: "page-2" },
    });
    fixture.mode("hang");
    const others = Promise.allSettled(Array.from({ length: 7 }, () => browser.peers({})));
    expect(await callsReach(fixture, 9)).toBe(9);
    expect(
      Option.isNone(await Effect.runPromise(pages.permits.withPermitsIfAvailable(1)(Effect.void)))
    ).toBe(true);

    // Bypass the HTTP host's own eight slots. Observe the local read actually
    // trying to enter the same semaphore before we interrupt the browser.
    const attempted = Promise.withResolvers<number>();
    const acquire = pages.permits.withPermits.bind(pages.permits);
    pages.permits.withPermits = (count) => (read) =>
      Effect.suspend(() => {
        attempted.resolve(count);
        return acquire(count)(read);
      });
    fixture.mode("normal");
    const local = createClient({ deps: { pages } }).observations.history({ limit: 1 });
    expect(await Promise.race([attempted.promise, local.then(() => 0)])).toBe(1);
    expect(fixture.calls).toHaveLength(9);
    controller.abort();
    expect(await paged).toBe("cancelled");
    expect(await local).toMatchObject({
      messages: [{ id: message.id }],
      snapshot: { ledger: LEDGER, t: AT },
    });
    // A released permit and the upstream socket's abort arrive independently.
    for (let attempt = 0; attempt < 250 && fixture.abortCount() < 1; attempt++) await Bun.sleep(2);
    expect(fixture.abortCount()).toBe(1);
    fixture.release();
    for (const result of await others)
      expect(result).toMatchObject({
        status: "fulfilled",
        value: { peers: [{ address: peer.address }] },
      });
    expect(fixture.methods).toEqual([
      "server/discover",
      "tools/list",
      ...Array(10).fill("tools/call"),
    ]);
  } finally {
    controller.abort();
    fixture.release();
    await viewer?.close();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.close();
  }
}, 10_000);

test("a response body of exactly the byte cap is read, and one byte more is refused", async () => {
  const fixture = await setup();
  const scope = Scope.makeUnsafe();
  try {
    const reader = await readerFor(fixture, scope);
    fixture.mode("sized");
    fixture.size(MAX_MESSAGE_BYTES);
    const atCap = await Effect.runPromise(Effect.exit(reader.history({ limit: 50 })));
    expect(Exit.isSuccess(atCap) && atCap.value.messages[0]?.body).toBe("€ sized");
    fixture.size(MAX_MESSAGE_BYTES + 1);
    const overCap = await Effect.runPromise(Effect.exit(reader.history({ limit: 50 })));
    expect(Exit.isFailure(overCap) && JSON.stringify(overCap.cause)).toContain(
      "ObservationUnavailable"
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.close();
  }
});

test("eight active reads bound load and overflow fails without another upstream call", async () => {
  const fixture = await setup();
  fixture.mode("hang");
  try {
    const pending = Array.from({ length: 8 }, () => fixture.client.history({ limit: 50 }));
    while (fixture.calls.length < 8) await Bun.sleep(2);
    const overflow = await fixture.direct("/rpc/peers", post({}));
    expect(overflow.status).toBe(503);
    expect(fixture.calls).toHaveLength(8);
    fixture.release();
    expect((await Promise.all(pending)).length).toBe(8);
  } finally {
    await fixture.close();
  }
});

test("stalled chunked input is cancelled by deadline, releasing intake slots", async () => {
  const fixture = await setup();
  const history = () => fixture.direct("/rpc/history", post({ limit: 50 }));
  let cancelled = 0;
  const stream = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"json":'));
      },
      cancel() {
        cancelled++;
      },
    });
  try {
    const pending = Array.from({ length: 8 }, () =>
      fixture.direct("/rpc/history", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stream(),
      })
    );
    // Direct requests take a slot before the first await. The ninth must be refused in both batches.
    const stalled = await Promise.all([...pending, history()]);
    expect(stalled.map((response) => response.status)).toEqual([...Array(8).fill(504), 503]);
    expect(cancelled).toBe(8);
    expect(fixture.calls).toHaveLength(0);

    const recovered = await Promise.all(Array.from({ length: 9 }, history));
    expect(recovered.map((response) => response.status)).toEqual([...Array(8).fill(200), 503]);
    expect(fixture.calls).toHaveLength(8);
  } finally {
    await fixture.close();
  }
});

test("close cancels stalled intake and active calls, is idempotent and prevents later work", async () => {
  const fixture = await setup();
  let cancelled = 0;
  const input = fixture.direct("/rpc/history", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new ReadableStream({
      cancel() {
        cancelled++;
      },
    }),
  });
  fixture.mode("hang");
  const call = fixture.client.peers({}).catch(() => undefined);
  while (fixture.calls.length === 0) await Bun.sleep(2);
  await Promise.all([fixture.viewer.close(), fixture.viewer.close()]);
  expect((await input).status).toBe(499);
  expect(cancelled).toBe(1);
  await call;
  expect((await fixture.direct("/rpc/history", post({ limit: 50 }))).status).toBe(503);
  expect(fixture.calls).toHaveLength(1);
  await fixture.close();
});

test("a port another owner holds on any interface is refused, leaving that owner's traffic", async () => {
  const assets = new Map();
  // On macOS a wildcard listener can share a port with a more specific loopback owner.
  // Pick the port on loopback first, then exercise both wildcard binds on that same port.
  let port = 0;
  for (const hostname of ["127.0.0.1", "0.0.0.0", "::"]) {
    let requests = 0;
    const holder = Bun.serve({
      hostname,
      port,
      fetch() {
        requests++;
        return new Response(null, { status: 204 });
      },
    });
    try {
      port = holder.port ?? 0;
      expect(port).toBeGreaterThan(0);
      const checkOwner = async (count: number) => {
        // Reusing an existing connection could hide a new listener taking loopback traffic.
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          keepalive: false,
          redirect: "error",
        });
        await response.body?.cancel();
        const request = `${hostname}:${port} request ${count}`;
        expect(response.status, request).toBe(204);
        expect(requests, request).toBe(count);
      };
      await checkOwner(1);
      await expect(
        createViewer({ port, busPort: 1, assets }).then((viewer) => viewer.close())
      ).rejects.toThrow(ViewerPortInUse);
      await checkOwner(2);
    } finally {
      await holder.stop(true);
    }
  }
  const viewer = await createViewer({ port, busPort: 1, assets });
  try {
    expect(viewer.url.port).toBe(String(port));
  } finally {
    await viewer.close();
  }
});
