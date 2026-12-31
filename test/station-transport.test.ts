import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InvalidQuery } from "@agent-bus/protocol/errors";
import { Join, Read } from "@agent-bus/protocol/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Layer } from "effect";
import { McpProtocol, McpSchema, McpServer, Toolkit } from "effect/ai";
import { HttpEffect, HttpRouter } from "effect/http";
import { stationLink } from "../apps/agent-bus/src/station-link.ts";
import { serverIdentity, stationExchange } from "../apps/agent-bus/src/station-transport.ts";
import { participantMcp } from "../plugins/server/mcp/bus/src/participant.ts";
import { installStationIdentity } from "./station-identity.ts";

const target = {
  station: crypto.randomUUID(),
  authority: crypto.randomUUID(),
  ledger: "fixture:main",
  incarnation: "bgenesis",
  era: 1,
  anchor: { head: 3, commit: "bpinned" },
};
const url = "https://bus-authority.test/station/v1/mcp";

test("an enrolled station authenticates every new connection before sending HTTP", async () => {
  const root = mkdtempSync("/tmp/bus-link-");
  try {
    const identity = (name?: string) => {
      const dir = mkdtempSync(join(root, "server-"));
      installStationIdentity(dir, name);
      return serverIdentity(dir);
    };
    const first = await identity();
    const next = await identity();
    const wrongName = await identity("other.test");
    const trust = (cert: string) =>
      writeFileSync(join(root, "authority.pem"), cert, { mode: 0o600 });
    const key = randomBytes(32).toString("hex");
    writeFileSync(join(root, target.station + ".key"), key, { mode: 0o600 });
    const exchange = stationExchange({ root, target });
    const call = () => exchange(new Request(url, { method: "POST", body: "fixture" }));
    const seen: boolean[] = [];
    const serve = (tls: typeof first) =>
      Bun.serve({
        unix: join(root, "bus.sock"),
        tls,
        fetch(request) {
          seen.push(request.headers.get("authorization") === "Bearer " + key);
          return new Response("received");
        },
      });

    trust(first.cert);
    const original = serve(first);
    try {
      expect(await (await call()).text()).toBe("received");
      // The previous server is still running, but its connection is no longer trusted.
      trust(next.cert);
      await expect(call()).rejects.toThrow();
      expect(seen).toEqual([true]);
    } finally {
      await original.stop(true);
    }

    trust(first.cert);
    const replacement = serve(next);
    try {
      // Same name and socket as before. A new leaf needs explicit enrollment.
      await expect(call()).rejects.toThrow();
      expect(seen).toEqual([true]);
      trust(next.cert);
      expect(await (await call()).text()).toBe("received");
      expect(seen).toEqual([true, true]);
    } finally {
      await replacement.stop(true);
    }

    trust(wrongName.cert);
    const unrelated = serve(wrongName);
    try {
      await expect(call()).rejects.toThrow();
      expect(seen).toEqual([true, true]);
      // The listener and the pinned leaf work for their own name, without any station secret.
      const control = await fetch("https://other.test/", {
        unix: join(root, "bus.sock"),
        tls: { ca: wrongName.cert, rejectUnauthorized: true },
        keepalive: false,
      });
      expect(await control.text()).toBe("received");
      expect(seen).toEqual([true, true, false]);
    } finally {
      await unrelated.stop(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("station exchange refuses redirects and forwards cancellation to the active request", async () => {
  const root = mkdtempSync("/tmp/bus-route-");
  const release = Promise.withResolvers<void>();
  try {
    installStationIdentity(root);
    const key = randomBytes(32).toString("hex");
    writeFileSync(join(root, target.station + ".key"), key, { mode: 0o600 });
    const requests: string[] = [];
    const started = Promise.withResolvers<void>();
    const canceled = Promise.withResolvers<void>();
    const server = Bun.serve({
      unix: join(root, "bus.sock"),
      tls: await serverIdentity(root),
      async fetch(request) {
        const path = new URL(request.url).pathname;
        requests.push(path);
        if (requests.length === 1) return Response.redirect(new URL("/mcp", url).href, 307);
        if (path === "/mcp") return new Response("unexpected");
        request.signal.addEventListener("abort", () => canceled.resolve(), { once: true });
        started.resolve();
        await release.promise;
        return new Response("finished");
      },
    });
    try {
      const exchange = stationExchange({ root, target });
      const post = { method: "POST", body: "fixture" };
      await expect(exchange(new Request(url, post))).rejects.toThrow();
      expect(requests).toEqual(["/station/v1/mcp"]);
      const abort = new AbortController();
      const deadline = once(AbortSignal.timeout(2000), "abort").then(() => {
        throw new Error("Station request or cancellation did not reach the listener.");
      });
      const pending = exchange(new Request(url, { ...post, signal: abort.signal }));
      await Promise.race([started.promise, pending, deadline]);
      abort.abort();
      await Promise.race([expect(pending).rejects.toThrow(), deadline]);
      await Promise.race([canceled.promise, deadline]);
      expect(requests).toEqual(["/station/v1/mcp", "/station/v1/mcp"]);
    } finally {
      release.resolve();
      await server.stop(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

const inProcess = (
  path: HttpRouter.PathInput,
  registrations: Layer.Layer<never, unknown, McpServer.McpServer>
) =>
  HttpRouter.toHttpEffect(
    McpServer.layerHttp({
      name: "fixture",
      version: "1",
      path,
      registrations,
      protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
    })
  ).pipe(Effect.map((route) => HttpEffect.toWebHandler(Effect.interruptible(route))));

test("SDK callers can recover uncertain station calls without an automatic replay", () =>
  Effect.gen(function* () {
    const holder = { address: "fixture/inbox", session: "owner" };
    const nextReadId = Bun.randomUUIDv7();
    const message = {
      id: Bun.randomUUIDv7(),
      ts: new Date().toISOString(),
      kind: "message",
      from: "fixture/sender",
      to: [holder.address],
      body: "unconfirmed",
    } as const;
    let calls = 0;
    type Fault = "rpc" | "internal" | "lost" | "mismatch";
    let fault: Fault | undefined;
    // A batch without a receipt and a different joined address both fit the success schemas.
    const tools = Toolkit.make(Join, Read);
    const handlers = tools.toLayer({
      bus_read: () =>
        fault === "mismatch"
          ? Effect.succeed({ messages: [message], nextReadId })
          : Effect.fail(new InvalidQuery({ message: "Read allowance too small" })),
      bus_join: ({ address }) =>
        Effect.succeed({
          address: fault === "mismatch" ? "fixture/other" : address,
          cursor: 0,
          associations: [],
          nextReadId,
        }),
    });
    const remote = yield* inProcess(
      "/station/v1/mcp",
      McpServer.toolkit(tools).pipe(Layer.provide(handlers))
    );
    const link = yield* stationLink(async (request) => {
      if (request.headers.get("mcp-method") !== "tools/call") return remote(request);
      calls++;
      if (fault === "rpc" || fault === "internal") {
        const { id } = (await request.json()) as { id: string | number };
        const error = { code: -32603, message: "private-detail", data: "private-data" };
        const result = {
          isError: true,
          _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
          content: [{ type: "text", text: "private-detail" }],
        };
        return Response.json({ jsonrpc: "2.0", id, ...(fault === "rpc" ? { error } : { result }) });
      }
      const response = await remote(request);
      if (fault !== "lost") return response;
      await response.body?.cancel();
      throw new Error("private-detail");
    });
    const plugin = participantMcp(link.client, link.tools, Effect.never);
    const local = yield* inProcess(
      "/mcp",
      plugin.register({
        clients: {},
        resources: {
          has: () => false,
          get: () => {
            throw new Error("Unexpected station resource");
          },
        },
      })
    );
    yield* Effect.promise(async () => {
      const client = new Client({ name: "participant", version: "1" });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL("http://station.invalid/mcp"), {
            fetch: (input, init) => local(new Request(input.toString(), init)),
          })
        );
        // The SDK caches success validators here. Error data presented as structured
        // success would throw at callTool and lose the recovery instructions.
        const catalog = await client.listTools();
        expect(
          catalog.tools.find((tool) => tool.name === "bus_read")?.outputSchema?.required
        ).toContain("messages");
        const joining = { ...holder, runtime: "other", cwd: "/test" };
        const joined = await client.callTool({ name: "bus_join", arguments: joining });
        expect(joined.isError).not.toBe(true);
        expect(joined.structuredContent).toMatchObject({ address: holder.address });
        const read = () => ({ ...holder, readId: Bun.randomUUIDv7(), maxResultBytes: 3500 });
        const refused = await client.callTool({ name: "bus_read", arguments: read() });
        expect(refused).toMatchObject({
          isError: true,
          _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
        });
        expect(JSON.stringify(refused.content)).toContain("Read allowance too small");
        const uncertain = async (name: "bus_read" | "bus_join", problem: Fault) => {
          fault = problem;
          const args = name === "bus_read" ? read() : joining;
          const before = calls;
          const result = await client.callTool({ name, arguments: args });
          expect(calls - before).toBe(1);
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toBeUndefined();
          expect(JSON.stringify(result)).not.toContain("private-");
          const text = JSON.stringify(result.content);
          expect(text).toMatch(/uncertain/i);
          if ("readId" in args) expect(text).toContain(args.readId);
        };
        expect(calls).toBe(2);
        await uncertain("bus_read", "rpc");
        await uncertain("bus_read", "internal");
        await uncertain("bus_read", "mismatch");
        await uncertain("bus_join", "mismatch");
        await uncertain("bus_join", "lost");
      } finally {
        await client.close();
      }
    });
  }).pipe(Effect.scoped, Effect.runPromise));
