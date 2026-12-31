import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InvalidQuery } from "@agent-bus/protocol/errors";
import {
  Join,
  ListPeers,
  Orient,
  Publish,
  Queries,
  Query,
  Read,
  RunQuery,
  SetActivity,
} from "@agent-bus/protocol/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Layer } from "effect";
import { McpProtocol, McpSchema, McpServer, Toolkit } from "effect/ai";
import { HttpEffect, HttpRouter } from "effect/http";
import { stationLink } from "../apps/agent-bus/src/station-link.ts";
import { serverIdentity, stationExchange } from "../apps/agent-bus/src/station-transport.ts";
import { participantMcp } from "../plugins/server/mcp/bus/src/participant.ts";
import { projectStation } from "../plugins/server/mcp/bus/src/station-scope.ts";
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

test.each(["page", "item"])(
  "station discovery stops at its %s limit without accepting a partial catalogue",
  (limit) =>
    Effect.gen(function* () {
      const tools = Toolkit.make(ListPeers);
      const remote = yield* inProcess(
        "/station/v1/mcp",
        McpServer.toolkit(tools).pipe(
          Layer.provide(tools.toLayer({ bus_peers: () => Effect.succeed({ peers: [] }) }))
        )
      );
      let pages = 0;
      const error = yield* stationLink(async (request) => {
        const response = await remote(request);
        if (request.headers.get("mcp-method") !== "tools/list") return response;
        pages++;
        const page = (await response.json()) as {
          result: { tools: McpSchema.Tool[]; nextCursor?: string };
        };
        if (limit === "page") page.result.nextCursor = "more";
        else {
          const [peer] = page.result.tools;
          if (!peer) throw new Error("Missing fixture descriptor");
          page.result.tools = Array.from(
            { length: 33 },
            (_, i) => new McpSchema.Tool({ ...peer, name: "peer_" + i })
          );
        }
        return Response.json(page);
      }).pipe(Effect.flip);
      expect(pages).toBe(1);
      expect(error).toMatchObject({ reason: { _tag: "LimitError" } });
    }).pipe(Effect.scoped, Effect.runPromise)
);

const julyRequest = (name: string, args: Record<string, unknown>) => {
  const version = McpProtocol.v2026_07_28.protocolVersion;
  return new Request("http://station.invalid/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "participant", version: "1.0.0" },
        },
      },
    }),
  });
};

test("November and July callers can recover uncertain station calls without an automatic replay", () =>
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
    const page = {
      name: "history",
      catalogueVersion: 1,
      ledger: target.incarnation,
      t: target.anchor.head,
      unit: "message",
      args: {},
      rows: [],
      damage: "checked",
      damaged: 0,
      damagedTotal: 0,
      exhausted: true,
      complete: true,
      note: "No messages at this commit.",
    } as const;
    let calls = 0;
    type Fault = "rpc" | "internal" | "lost" | "mismatch";
    let fault: Fault | undefined;
    // A batch without a receipt and a different joined address both fit the success schemas.
    // A newer authority can add tools without changing the station's local surface.
    const tools = Toolkit.make(
      Join,
      Read,
      RunQuery,
      Queries,
      ListPeers,
      Orient,
      Publish,
      SetActivity,
      Query
    );
    const handlers = tools.toLayer({
      bus_query: () => Effect.die("No raw access"),
      bus_run_query: ({ name }) =>
        name !== "search"
          ? Effect.succeed(page)
          : Effect.fail(new InvalidQuery({ message: "Rejected by query policy" })),
      bus_publish: ({ operation }) =>
        Effect.succeed({
          id: fault === "mismatch" ? message.id : (operation ?? ""),
          ts: message.ts,
        }),
      bus_activity: ({ operation }) =>
        Effect.succeed({
          status: "APPLIED" as const,
          operation: fault === "mismatch" ? message.id : operation,
          activity: "inactive" as const,
          cut: { head: page.t, incarnation: page.ledger },
          mutes: [],
        }),
      bus_peers: () => Effect.succeed({ peers: [] }),
      bus_queries: () => Effect.die("Unexpected catalogue call"),
      bus_orient: () => Effect.die("Unexpected orientation call"),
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
      McpServer.toolkit(tools).pipe(
        Layer.provide(handlers),
        Layer.updateService(McpServer.McpServer, projectStation)
      )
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
        const transport = new StreamableHTTPClientTransport(new URL("http://station.invalid/mcp"), {
          fetch: (input, init) => local(new Request(input.toString(), init)),
        });
        await client.connect(transport);
        expect(transport.protocolVersion).toBe(McpProtocol.v2025_11_25.protocolVersion);
        expect(transport.sessionId).toBeDefined();
        // The SDK caches success validators here. Error data presented as structured
        // success would throw at callTool and lose the recovery instructions.
        const catalog = await client.listTools();
        expect(catalog.tools).toHaveLength(8);
        expect(
          catalog.tools.find((tool) => tool.name === "bus_publish")?.inputSchema.required
        ).toContain("operation");
        expect(catalog.tools.some((tool) => tool.name === "bus_query")).toBe(false);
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
        const november = (name: string, args: Record<string, unknown>) =>
          client.callTool({ name, arguments: args });
        const july = async (name: string, args: Record<string, unknown>) => {
          const response = await local(julyRequest(name, args));
          expect(response.status).toBe(200);
          const rpc = (await response.json()) as { result?: unknown };
          return CallToolResultSchema.parse(rpc.result);
        };
        const uncertain = async (
          call: typeof november | typeof july,
          name: string,
          args: Record<string, unknown>,
          problem: Fault
        ) => {
          fault = problem;
          const prior = calls;
          const result = await call(name, args);
          fault = undefined;
          expect(calls).toBe(prior + 1);
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toBeUndefined();
          expect(JSON.stringify(result)).not.toContain("private-");
          const text = JSON.stringify(result.content);
          expect(text).toMatch(/uncertain/i);
          if (typeof args.readId === "string") expect(text).toContain(args.readId);
          if (typeof args.operation === "string") {
            expect(text).toContain(args.operation);
            expect(text).toMatch(/retry|repeat/i);
          }
        };
        expect(calls).toBe(2);
        await uncertain(november, "bus_read", read(), "rpc");
        await uncertain(november, "bus_read", read(), "internal");
        await uncertain(november, "bus_read", read(), "mismatch");
        await uncertain(november, "bus_join", joining, "mismatch");
        await uncertain(november, "bus_join", joining, "lost");

        fault = "lost";
        const before = calls;
        const unavailable = await client.callTool({ name: "bus_peers", arguments: {} });
        expect(calls).toBe(before + 1);
        expect(unavailable).toMatchObject({
          isError: true,
          _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
        });
        expect(JSON.stringify(unavailable)).not.toMatch(/join|readId|private-detail/i);

        fault = undefined;
        for (const call of [november, july]) {
          const publish = {
            from: holder.address,
            session: holder.session,
            to: [message.from],
            body: "hello",
            operation: Bun.randomUUIDv7(),
          };
          const activity = { ...holder, activity: "inactive", operation: Bun.randomUUIDv7() };
          await uncertain(call, "bus_publish", publish, "lost");
          await uncertain(call, "bus_publish", publish, "mismatch");
          await uncertain(call, "bus_activity", activity, "lost");
          await uncertain(call, "bus_activity", activity, "mismatch");
          expect((await call("bus_publish", publish)).structuredContent).toMatchObject({
            id: publish.operation,
          });
          expect((await call("bus_activity", activity)).structuredContent).toMatchObject({
            operation: activity.operation,
          });
        }

        // A schema-valid page can belong to another request or exceed the caller's allowance.
        const pin = { name: page.name, ledger: page.ledger, t: page.t };
        const size = Buffer.byteLength(JSON.stringify(page));
        expect(
          (await july("bus_run_query", { ...pin, maxPageBytes: size })).structuredContent
        ).toEqual(page);
        for (const mismatch of [
          { name: "counts" },
          { ledger: "other" },
          { t: page.t + 1 },
          { maxPageBytes: size - 1 },
        ]) {
          const result = await july("bus_run_query", { ...pin, ...mismatch });
          expect(result).toMatchObject({
            isError: true,
            _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
          });
          expect(result.structuredContent).toBeUndefined();
        }

        // The private client adds its own metadata to a full-sized July request.
        const search = (text: string) => ({ name: "search", args: { text, limit: 1 } });
        const overhead = (await julyRequest("bus_run_query", search("")).arrayBuffer()).byteLength;
        const prior = calls;
        const refusedSearch = await july("bus_run_query", search("k".repeat(64 * 1024 - overhead)));
        expect(JSON.stringify(refusedSearch.content)).toContain("Rejected by query policy");
        expect(calls).toBe(prior + 1);
      } finally {
        await client.close();
      }
    });
  }).pipe(Effect.scoped, Effect.runPromise));
