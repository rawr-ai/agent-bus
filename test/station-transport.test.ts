import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InvalidQuery, NotOwner } from "@agent-bus/protocol/errors";
import { MIN_READ_RESULT_BYTES, READ_ID } from "@agent-bus/protocol/mailbox";
import { ListPeers, Query } from "@agent-bus/protocol/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { Context, Effect, Exit, Layer } from "effect";
import { McpProtocol, McpSchema, McpServer, Toolkit } from "effect/ai";
import { HttpEffect, HttpRouter } from "effect/http";
import { checkStation, startStation } from "../apps/agent-bus/src/participant-station.ts";
import { stationLink } from "../apps/agent-bus/src/station-link.ts";
import { serverIdentity, stationExchange } from "../apps/agent-bus/src/station-transport.ts";
import { busMcp, stationMcp } from "../plugins/server/mcp/bus/src/index.ts";
import { participantMcp } from "../plugins/server/mcp/bus/src/participant.ts";
import { participantTool } from "../plugins/server/mcp/bus/src/station-scope.ts";
import { BusToolkit, stationTools } from "../plugins/server/mcp/bus/src/toolkit.ts";
import { driverRecoveryProof } from "./station-dispatch.ts";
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

test(
  "the station driver retires interrupted work before accepting a fresh grant",
  driverRecoveryProof
);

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
  registrations: Layer.Layer<never, unknown, McpServer.McpServer>,
  instructions = "",
  caller = Context.empty()
) =>
  HttpRouter.toHttpEffect(
    McpServer.layerHttp({
      name: "fixture",
      version: "1",
      path,
      instructions,
      registrations,
      protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
    })
  ).pipe(
    Effect.map((route) =>
      HttpEffect.toWebHandler(Effect.provideContext(Effect.interruptible(route), caller))
    )
  );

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

const julyRequest = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
  const version = McpProtocol.v2026_07_28.protocolVersion;
  return new Request("http://station.invalid/mcp", {
    ...(signal ? { signal } : {}),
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

type Args = Record<string, unknown>;
type Fault = "rpc" | "internal" | "lost" | "mismatch" | "extra" | "text" | "append";

interface StationOptions {
  readonly dispatch?: boolean;
  readonly ordinaryCodex?: boolean;
  readonly historyRows?: ReadonlyArray<Args>;
}

const fixture = Effect.fnUntraced(function* (options: StationOptions) {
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
    rows: options.historyRows ?? [],
    damage: "checked",
    damaged: 0,
    damagedTotal: 0,
    exhausted: true,
    complete: true,
    note: "Fixture history.",
  } as const;
  const calls: Array<{ name: string; arguments: Args }> = [];
  const gate = () => ({
    started: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    interrupted: Promise.withResolvers<boolean>(),
  });
  const waits = new Map<string, ReturnType<typeof gate>>();
  const hold = (readId: string) => {
    const pending = gate();
    waits.set(readId, pending);
    return pending;
  };
  const batch = (readId?: string) => ({
    messages: [message],
    nextReadId,
    ...(readId ? { receipt: { readId, from: 0, through: 1, replayed: false } } : {}),
  });
  let fault: Fault | undefined;
  let dropped: unknown;
  // A batch without a receipt and a different joined address both fit the success schemas.
  // A newer authority can add tools without changing the station's local surface.
  const tools = Toolkit.make(
    ...Object.values(stationTools),
    Query,
    BusToolkit.tools.bus_observe_wake,
    BusToolkit.tools.bus_check_wake_binding
  );
  const cut = { head: page.t, incarnation: page.ledger };
  const notification = {
    ...message,
    from: holder.address,
    to: ["*"],
    origin: { host: "first-authority" },
  };
  const write = ({ operation, expected }: { operation: string; expected: string | null }) =>
    Effect.succeed({
      status: "APPLIED" as const,
      operation: operation.toLowerCase(),
      expected: expected?.toLowerCase() ?? null,
      revision: fault === "mismatch" ? nextReadId : operation.toLowerCase(),
      notification,
      cut,
    });
  const claim = ({ address, runtime }: { address: string; runtime: string }) =>
    Effect.succeed({
      ...(runtime === "claude" && address === holder.address ? { hooked: true as const } : {}),
      address: fault === "mismatch" ? "fixture/other" : address,
      cursor: 0,
      associations: [],
      nextReadId,
    });
  const handlers = tools.toLayer({
    bus_query: () => Effect.die("No raw access"),
    bus_observe_wake: () => Effect.die("No hosted observation"),
    bus_check_wake_binding: () => Effect.die("No hosted binding check"),
    bus_wake: () => Effect.succeed({ addresses: [holder.address], owns: true, superseded: false }),
    bus_directory: write,
    bus_bulletin: write,
    bus_owned_addresses: () => Effect.succeed({ addresses: [holder.address] }),
    bus_history: ({ query }) =>
      query === "refused"
        ? Effect.fail(new InvalidQuery({ message: "Narrow the history request" }))
        : Effect.succeed({ messages: [message] }),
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
    bus_queries: () =>
      Effect.succeed({
        catalogueVersion: page.catalogueVersion,
        ledger: page.ledger,
        headT: page.t,
        operations: [],
        raw: {
          tool: "bus_query" as const,
          prefixes: {},
          predicates: [],
          maxRows: 1,
          maxQueryLength: 1,
          note: "Resident only",
        },
      }),
    bus_orient: () => Effect.die("Unexpected orientation call"),
    bus_ack: ({ receipt: { readId, from, through } }) =>
      Effect.succeed({ receipt: { readId, from, through, replayed: false }, nextReadId }),
    bus_attention: () => Effect.succeed({ items: [] }),
    bus_read: ({ readId, maxResultBytes }) =>
      maxResultBytes === MIN_READ_RESULT_BYTES
        ? Effect.fail(new InvalidQuery({ message: "Read allowance too small" }))
        : Effect.succeed(batch(fault === "mismatch" ? undefined : readId)),
    bus_wait: ({ readId }) => {
      const pending = readId && waits.get(readId);
      if (!pending) return Effect.succeed(batch(readId));
      return Effect.promise(() => {
        pending.started.resolve();
        return pending.release.promise;
      }).pipe(
        Effect.as(batch(readId)),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            waits.delete(readId);
            pending.interrupted.resolve(Exit.hasInterrupts(exit));
          })
        )
      );
    },
    bus_join: (input) =>
      input.session === "successor"
        ? Effect.fail(
            new NotOwner({
              address: input.address,
              message: `Held by another session. Only with human approval use bus_takeover, holder "${message.id}".`,
            })
          )
        : claim(input),
    bus_takeover: claim,
    bus_leave: ({ address }) =>
      Effect.succeed({ address: fault === "mismatch" ? "fixture/other" : address }),
  });
  const authority = stationMcp(options.dispatch === true);
  let remote = yield* inProcess(
    "/station/v1/mcp",
    McpServer.toolkit(tools).pipe(
      Layer.provide(handlers),
      Layer.updateService(McpServer.McpServer, authority.project)
    ),
    authority.instructions
  );
  const replacement = Toolkit.make(stationTools.bus_wake);
  const next = yield* inProcess(
    "/station/v1/mcp",
    McpServer.toolkit(replacement).pipe(
      Layer.provide(
        replacement.toLayer({
          bus_wake: () =>
            Effect.succeed({ addresses: ["fixture/replacement"], owns: true, superseded: false }),
        })
      )
    )
  );
  const link = yield* stationLink(async (request) => {
    if (request.headers.get("mcp-method") !== "tools/call") return remote(request);
    const { id, params } = (await request.clone().json()) as {
      id: string | number;
      params: { name: string; arguments: Args };
    };
    calls.push({ name: params.name, arguments: params.arguments });
    if (fault === "rpc" || fault === "internal") {
      const error = { code: -32603, message: "private-detail", data: "private-data" };
      const result = {
        isError: true,
        _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
        content: [{ type: "text", text: "private-detail" }],
      };
      return Response.json({ jsonrpc: "2.0", id, ...(fault === "rpc" ? { error } : { result }) });
    }
    const response = await remote(request);
    // Corrupt the encoded result after the toolkit has applied its public schema.
    if (fault === "text" || fault === "append") {
      const rpc = (await response.json()) as { result: McpSchema.CallToolResult };
      const { content, structuredContent } = rpc.result;
      // Make a transport failure distinguishable from a rejected success.
      if (
        rpc.result.isError ||
        structuredContent === undefined ||
        content.length !== 1 ||
        content[0]?.type !== "text" ||
        content[0].text !== JSON.stringify(structuredContent)
      )
        return Response.json(rpc);
      const block = { type: "text", text: JSON.stringify({ detail: "private-text" }) };
      const changed = fault === "append" ? [...content, block] : [block];
      fault = undefined;
      return Response.json({ ...rpc, result: { ...rpc.result, content: changed } });
    }
    if (fault === "extra") {
      fault = undefined;
      const structuredContent =
        params.name === "bus_history"
          ? { messages: [{ ...message, origin: "private-origin" }] }
          : { addresses: [holder.address], session: "private-session" };
      const text = JSON.stringify(structuredContent);
      await response.body?.cancel();
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { structuredContent, content: [{ type: "text", text }] },
      });
    }
    if (fault !== "lost") return response;
    dropped = await response.json();
    if (params.name === "bus_wake") remote = next;
    throw new Error("private-detail");
  });
  const resources = {
    has: () => false,
    get: (): never => {
      throw new Error("Unexpected station resource");
    },
  };
  const { plugin, instructions } = participantMcp(
    link.client,
    link.tools,
    Effect.never,
    options.ordinaryCodex
  );
  const local = yield* inProcess("/mcp", plugin.register({ clients: {}, resources }), instructions);
  // Replace only the private listener. The public client retains its original catalogue.
  let invoked = 0;
  const manual = stationMcp(false);
  const manualListener = inProcess(
    "/station/v1/mcp",
    busMcp
      .register({
        clients: {
          get bus(): never {
            invoked++;
            throw new Error("A rejected claim reached the service");
          },
        },
        resources,
      })
      .pipe(Layer.updateService(McpServer.McpServer, manual.project)),
    manual.instructions,
    manual.caller(target.station)
  );
  const downgraded = options.ordinaryCodex && options.dispatch ? yield* manualListener : undefined;
  const client = yield* Effect.acquireRelease(
    Effect.sync(() => new Client({ name: "participant", version: "1" })),
    (client) => Effect.promise(() => client.close())
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://station.invalid/mcp"), {
    fetch: (input, init) => local(new Request(input.toString(), init)),
  });
  const catalog = yield* Effect.promise(async () => {
    await client.connect(transport);
    expect(transport.protocolVersion).toBe(McpProtocol.v2025_11_25.protocolVersion);
    expect(transport.sessionId).toBeDefined();
    // The SDK caches success validators here. Error data presented as structured
    // success would throw at callTool and lose the recovery instructions.
    return client.listTools();
  });
  const november = (name: string, args: Args, signal?: AbortSignal) =>
    client.callTool({ name, arguments: args }, undefined, signal ? { signal } : {});
  const july = async (name: string, args: Args, signal?: AbortSignal) => {
    const response = await local(julyRequest(name, args, signal));
    // In-process HTTP reports a client abort as 499, where fetch would reject.
    if (response.status === 499) signal?.throwIfAborted();
    expect(response.status).toBe(200);
    expect(response.headers.has("mcp-session-id")).toBe(false);
    const rpc = (await response.json()) as { result?: unknown };
    return CallToolResultSchema.parse(rpc.result);
  };
  const uncertain = async (
    call: typeof november | typeof july,
    name: string,
    args: Args,
    problem: Fault
  ) => {
    dropped = undefined;
    fault = problem;
    const prior = calls.length;
    const result = await call(name, args);
    fault = undefined;
    expect(calls).toHaveLength(prior + 1);
    // Only a complete successful private result exercises ambiguity after dispatch.
    if (problem === "lost")
      expect(dropped).toMatchObject({ result: { structuredContent: expect.any(Object) } });
    expect(result).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
    });
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("private-");
    const text = JSON.stringify(result.content);
    expect(text).toMatch(/uncertain/i);
    if (problem === "text" || problem === "append") expect(text).toContain("invalid tool result");
    const sent = calls[prior]!;
    expect(sent.name).toBe(name);
    expect(sent.arguments).toMatchObject(args);
    if (name === "bus_directory" || name === "bus_bulletin")
      expect(text).toContain(`expected ${args.expected}`);
    if (name === "bus_join" || name === "bus_takeover" || name === "bus_leave") {
      expect(text).toContain("bus_owned_addresses");
      expect(text).toContain("bus_peers");
      expect(text).not.toMatch(/readId|operation|retry/i);
    } else if (name === "bus_ack") {
      expect(text).toContain("Repeat bus_ack with the same peek receipt");
    } else {
      const key = sent.arguments.readId ?? sent.arguments.operation;
      expect(key).toMatch(READ_ID);
      expect(text).toContain(String(key));
      expect(text).toMatch(/retry|repeat/i);
      if (name === "bus_read" || name === "bus_wait") {
        expect(sent.arguments.maxResultBytes).toBe(args.maxResultBytes ?? 4 * 1024 * 1024);
        expect(text).toContain(String(sent.arguments.maxResultBytes));
      }
    }
    return sent.arguments;
  };
  return {
    holder,
    page,
    message,
    notification,
    november,
    july,
    catalog,
    instructions: client.getInstructions(),
    privateTools: link.tools,
    remote,
    downgrade: () => {
      if (!downgraded) throw new Error("No replacement authority");
      remote = downgraded;
    },
    invoked: () => invoked,
    uncertain,
    calls,
    waits,
    hold,
    corruptNext: (mode: "extra" | "text") => {
      fault = mode;
    },
    sessionId: () => transport.sessionId,
    loseWake: async (call: typeof november | typeof july, args: Args) => {
      fault = "lost";
      const result = await call("bus_wake", args);
      fault = undefined;
      expect(dropped).toMatchObject({
        result: {
          structuredContent: { addresses: [holder.address], owns: true, superseded: false },
        },
      });
      return result;
    },
    lose: async () => {
      fault = "lost";
      const result = await november("bus_peers", {});
      fault = undefined;
      return result;
    },
  };
});

const withStation = (
  run: (s: Effect.Success<ReturnType<typeof fixture>>) => Promise<void>,
  options: StationOptions = {}
) =>
  fixture(options).pipe(
    Effect.flatMap((s) => Effect.promise(() => run(s))),
    Effect.scoped,
    Effect.runPromise
  );

test("station filters discovery and preserves declared failures and recovery guidance", () =>
  withStation(async ({ catalog, holder, november, calls, uncertain, lose }) => {
    expect(catalog.tools).toHaveLength(18);
    const takeover = catalog.tools.find((tool) => tool.name === "bus_takeover");
    expect(takeover?.annotations?.destructiveHint).toBe(true);
    expect(takeover?.description).toContain("human");
    expect(takeover?.inputSchema.required).toContain("holder");
    expect(takeover?.inputSchema.properties).not.toHaveProperty("codexThreadId");
    expect(takeover?.inputSchema.properties?.runtime).toMatchObject({
      enum: ["other", "human", "claude"],
    });
    expect(
      catalog.tools.find((tool) => tool.name === "bus_join")?.inputSchema.properties?.runtime
    ).toMatchObject({ enum: ["other", "human", "claude"] });
    for (const name of ["bus_query", "bus_observe_wake", "bus_check_wake_binding"])
      expect(catalog.tools.some((tool) => tool.name === name)).toBe(false);
    expect(
      catalog.tools.find((tool) => tool.name === "bus_publish")?.inputSchema.required
    ).not.toContain("operation");
    const readTool = catalog.tools.find((tool) => tool.name === "bus_read");
    expect(readTool?.outputSchema?.required).toContain("messages");
    expect(readTool?.inputSchema.required).not.toContain("readId");
    expect(readTool?.inputSchema.required).not.toContain("maxResultBytes");
    expect(readTool?.inputSchema.properties).toHaveProperty("peek");
    const joining = { ...holder, runtime: "other", cwd: "/test" };
    const joined = await november("bus_join", joining);
    expect(joined.isError).not.toBe(true);
    expect(joined.structuredContent).toMatchObject({ address: holder.address });
    const read = () => ({ ...holder, readId: Bun.randomUUIDv7(), maxResultBytes: 3500 });
    const refused = await november("bus_read", {
      ...read(),
      maxResultBytes: MIN_READ_RESULT_BYTES,
    });
    expect(refused).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
    });
    expect(JSON.stringify(refused.content)).toContain("Read allowance too small");
    expect(calls).toHaveLength(2);
    await uncertain(november, "bus_read", read(), "rpc");
    await uncertain(november, "bus_read", read(), "internal");
    await uncertain(november, "bus_read", read(), "mismatch");
    await uncertain(november, "bus_join", joining, "mismatch");
    await uncertain(november, "bus_join", joining, "lost");

    const before = calls.length;
    const unavailable = await lose();
    expect(calls).toHaveLength(before + 1);
    expect(unavailable).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
    });
    expect(JSON.stringify(unavailable)).not.toMatch(/join|readId|private-detail/i);
  }));

const claims = ["bus_join", "bus_takeover"] as const;
for (const options of [
  { dispatch: true, ordinaryCodex: false },
  { dispatch: false, ordinaryCodex: true },
]) {
  test(`station keeps both claims manual with ${JSON.stringify(options)}`, () =>
    withStation(async ({ catalog, instructions, calls, november, july, holder, privateTools }) => {
      expect(instructions).not.toMatch(/codex/i);
      for (const name of claims) {
        const authority = privateTools.find((tool) => tool.name === name);
        expect(authority?.inputSchema.properties?.codexThreadId !== undefined).toBe(
          options.dispatch
        );
        const tool = catalog.tools.find((tool) => tool.name === name);
        expect(tool?.description).not.toMatch(/codex/i);
        expect(tool?.inputSchema.properties).not.toHaveProperty("codexThreadId");
        expect(tool?.inputSchema.properties?.runtime).toMatchObject({
          enum: ["other", "human", "claude"],
        });
        const args = {
          ...holder,
          runtime: "codex",
          cwd: "/station",
          ...(name === "bus_takeover" && { holder: "previous" }),
        };
        for (const call of [november, july]) {
          expect((await call(name, args)).isError).toBe(true);
          expect((await call(name, { ...args, codexThreadId: holder.session })).isError).toBe(true);
        }
      }
      expect(calls).toHaveLength(0);
    }, options));
}

test(
  "ordinary verification requires both claims while startup can still serve manual clients",
  () =>
    withStation(
      async ({ remote, holder }) => {
        const root = mkdtempSync("/tmp/bus-claims-");
        const link = { root, target };
        try {
          installStationIdentity(root);
          writeFileSync(join(root, target.station + ".key"), randomBytes(32).toString("hex"), {
            mode: 0o600,
          });
          let manual: (typeof claims)[number] | undefined;
          const calls: string[] = [];
          const server = Bun.serve({
            unix: join(root, "bus.sock"),
            tls: await serverIdentity(root),
            async fetch(request) {
              const method = request.headers.get("mcp-method");
              if (method === "tools/call") calls.push(request.headers.get("mcp-name") ?? "");
              const response = await remote(request);
              if (method !== "tools/list" || !manual) return response;
              const page = (await response.json()) as { result: { tools: McpSchema.Tool[] } };
              page.result.tools = page.result.tools.map((tool) =>
                tool.name === manual ? participantTool(tool, false) : tool
              );
              return Response.json(page);
            },
          });
          try {
            await Effect.runPromise(checkStation(link, true));
            // A capable authority alone cannot start the pull.
            expect(await Effect.runPromise(Effect.scoped(startStation(0, link)))).toBeUndefined();
            const home = {};
            const open = Effect.succeed(home);
            expect(
              await Effect.runPromise(Effect.scoped(startStation(0, link, undefined, open)))
            ).toBe(home);
            expect(
              await Effect.runPromise(
                Effect.scoped(startStation(0, link, undefined, Effect.fail("busy")))
              )
            ).toBeUndefined();
            for (const name of claims) {
              manual = name;
              await Effect.runPromise(checkStation(link));
              const error = await Effect.runPromise(Effect.flip(checkStation(link, true)));
              expect(error).toMatchObject({
                message: expect.stringContaining("bus_join and bus_takeover"),
              });
            }
            expect(calls).toEqual([]);
            const ready = Promise.withResolvers<URL>();
            await Effect.gen(function* () {
              const forbidden = Effect.die("A manual peer cannot open the local driver.");
              expect(yield* startStation(0, link, ready.resolve, forbidden)).toBeUndefined();
              const endpoint = yield* Effect.promise(() => ready.promise);
              const client = yield* Effect.acquireRelease(
                Effect.sync(() => new Client({ name: "manual", version: "1" })),
                (client) => Effect.promise(() => client.close())
              );
              yield* Effect.promise(async () => {
                await client.connect(new StreamableHTTPClientTransport(endpoint));
                expect(client.getInstructions()).not.toMatch(/codex/i);
                const { tools } = await client.listTools();
                for (const name of claims) {
                  const tool = tools.find((t) => t.name === name);
                  expect(tool?.inputSchema.properties?.runtime).toMatchObject({
                    enum: ["other", "human", "claude"],
                  });
                  expect(tool?.inputSchema.properties).not.toHaveProperty("codexThreadId");
                }
                const result = await client.callTool({
                  name: "bus_join",
                  arguments: { ...holder, runtime: "other", cwd: "/test" },
                });
                expect(result.structuredContent).toMatchObject({ address: holder.address });
              });
            }).pipe(Effect.scoped, Effect.runPromise);
            expect(calls).toEqual(["bus_join"]);
          } finally {
            await server.stop(true);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
      { dispatch: true }
    ),
  20_000
);

test("Codex claims preserve consent and a cached catalogue cannot authorize either claim after downgrade", () =>
  withStation(
    async (station) => {
      const { catalog, calls, november, july, holder, sessionId } = station;
      const session = sessionId();
      expect(station.instructions).toContain("codexThreadId");
      expect(catalog.tools).toHaveLength(18);
      const original = { ...holder, runtime: "codex", cwd: "/station" };
      for (const name of claims) {
        const tool = catalog.tools.find((tool) => tool.name === name);
        expect(tool?.inputSchema.properties?.runtime).toMatchObject({
          enum: expect.arrayContaining(["codex"]),
        });
        expect(tool?.inputSchema.properties?.codexThreadId).toMatchObject({ type: "string" });
        expect(tool?.inputSchema.required).not.toContain("codexThreadId");
        expect(tool?.description).toContain("codexThreadId");
        if (name === "bus_takeover") {
          expect(tool?.inputSchema.required).toContain("holder");
          expect(tool?.annotations?.destructiveHint).toBe(true);
        }
        const args = { ...original, ...(name === "bus_takeover" && { holder: "previous" }) };
        for (const call of [november, july]) {
          const before = calls.length;
          for (const invalid of [
            { ...args, codexThreadId: "other" },
            { ...args, runtime: "claude", codexThreadId: args.session },
            { ...args, dispatch: true },
          ])
            expect((await call(name, invalid)).isError).toBe(true);
          expect(calls).toHaveLength(before);
          for (const input of [args, { ...args, codexThreadId: args.session }]) {
            const result = await call(name, input);
            expect(result.structuredContent).toMatchObject({ address: args.address });
            expect(result.structuredContent).not.toHaveProperty("hooked");
            expect(calls.at(-1)).toEqual({ name, arguments: input });
          }
          expect(calls).toHaveLength(before + 2);
        }
      }
      station.downgrade();
      const before = calls.length;
      for (const name of claims) {
        const claim = { ...original, ...(name === "bus_takeover" && { holder: "previous" }) };
        for (const call of [november, july]) {
          for (const args of [claim, { ...claim, codexThreadId: original.session }]) {
            expect(await call(name, args)).toMatchObject({
              isError: true,
              _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
            });
            expect(calls.at(-1)).toEqual({ name, arguments: args });
          }
        }
      }
      expect(calls).toHaveLength(before + 8);
      expect(station.invoked()).toBe(0);
      expect(sessionId()).toBe(session);
    },
    { dispatch: true, ordinaryCodex: true }
  ));

test("the station forwards a whole first history page only within the requested byte ceiling", () =>
  withStation(
    async ({ page, july, november, catalog, calls }) => {
      const tool = catalog.tools.find((entry) => entry.name === "bus_run_query");
      expect(tool?.inputSchema.properties?.maxPageBytes).toMatchObject({ maximum: 524_288 });
      const request = { name: "history", args: { direction: "backward", limit: 2 } };
      const text = JSON.stringify(page);
      const bytes = Buffer.byteLength(text);
      expect(text.length).toBeLessThan(65_536);
      expect(bytes).toBeGreaterThan(65_536);
      for (const call of [july, november]) {
        const wide = { ...request, maxPageBytes: bytes };
        const result = await call("bus_run_query", wide);
        expect(calls.at(-1)).toEqual({ name: "bus_run_query", arguments: wide });
        expect(result.structuredContent).toEqual(page);
        expect(result.content).toEqual([{ type: "text", text }]);
        // The fixture authority always returns the same page, even when it exceeds the request.
        for (const input of [request, { ...request, maxPageBytes: bytes - 1 }]) {
          const refused = await call("bus_run_query", input);
          expect(refused.isError).toBe(true);
          expect(refused.structuredContent).toBeUndefined();
        }
        const before = calls.length;
        expect((await call("bus_run_query", { ...request, maxPageBytes: 524_289 })).isError).toBe(
          true
        );
        expect(calls).toHaveLength(before);
      }
    },
    {
      historyRows: ["second", "first"].map((id) => ({
        id,
        body: "€".repeat(9_000) + '"\\'.repeat(1_800),
      })),
    }
  ));

test("the station refuses mismatched pages and forwards a full July request once", () =>
  withStation(async ({ page, july, calls }) => {
    // A schema-valid page can belong to another request or exceed the caller's allowance.
    const pin = { name: page.name, ledger: page.ledger, t: page.t };
    const size = Buffer.byteLength(JSON.stringify(page));
    expect((await july("bus_run_query", { ...pin, maxPageBytes: size })).structuredContent).toEqual(
      page
    );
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
    const prior = calls.length;
    const refusedSearch = await july("bus_run_query", search("k".repeat(64 * 1024 - overhead)));
    expect(JSON.stringify(refusedSearch.content)).toContain("Rejected by query policy");
    expect(calls).toHaveLength(prior + 1);
  }));

for (const revision of ["november", "july"] as const) {
  test(`${revision} correlates both revision writes and preserves the original notification`, () =>
    withStation(async (station) => {
      const { holder, notification, calls, uncertain } = station;
      const call = station[revision];
      const sender = { from: holder.address, session: holder.session };
      const create = {
        ...sender,
        operation: Bun.randomUUIDv7(),
        expected: null,
        directory: { id: "test", name: "Test", aliases: [], concerns: [] },
        audience: ["*"],
      };
      const replace = {
        ...sender,
        operation: Bun.randomUUIDv7(),
        expected: Bun.randomUUIDv7(),
        scope: { kind: "programme" },
        action: "publish",
        body: "News",
      };
      for (const [name, args] of [
        ["bus_directory", create],
        ["bus_bulletin", replace],
      ] as const) {
        const before = calls.length;
        const { expected, ...missing } = args;
        expect((await call(name, missing)).isError).toBe(true);
        expect(calls).toHaveLength(before);
        await uncertain(call, name, args, "lost");
        const retry = await call(name, args);
        expect(retry.structuredContent).toMatchObject({
          status: "APPLIED",
          operation: args.operation,
          expected,
          revision: args.operation,
          notification,
        });
        expect(retry.content).toEqual([
          { type: "text", text: JSON.stringify(retry.structuredContent) },
        ]);
        await uncertain(call, name, args, "mismatch");
        expect(calls.slice(before)).toEqual(Array(3).fill({ name, arguments: args }));
      }
    }));

  test(`${revision} preserves holder refusal and checks membership after unconfirmed changes`, () =>
    withStation(async (station) => {
      const { holder, message, calls, uncertain } = station;
      const call = station[revision];
      const successor = { address: holder.address, session: "successor" };
      const join = { ...successor, runtime: "claude", cwd: "/test" };
      const takeover = { ...join, holder: message.id };
      for (const input of [
        join,
        { ...takeover, runtime: "codex" },
        { ...takeover, codexThreadId: successor.session },
      ])
        expect((await call("bus_takeover", input)).isError).toBe(true);
      expect(calls).toHaveLength(0);
      const refusal = await call("bus_join", join);
      expect(refusal).toMatchObject({
        isError: true,
        _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "NotOwner" } },
      });
      expect(refusal.structuredContent).toBeUndefined();
      expect(JSON.stringify(refusal.content)).toContain(message.id);
      expect(calls).toEqual([{ name: "bus_join", arguments: join }]);
      for (const [name, args] of [
        ["bus_takeover", takeover],
        ["bus_leave", successor],
      ] as const) {
        expect((await call(name, args)).structuredContent).toMatchObject({
          address: holder.address,
          ...(name === "bus_takeover" ? { hooked: true } : {}),
        });
        for (const fault of ["lost", "mismatch"] as const)
          expect(await uncertain(call, name, args, fault)).toEqual(args);
      }
    }));

  test(`${revision} forwards ownership and history without exposing private fields`, () =>
    withStation(async (station) => {
      const { holder, message, calls, corruptNext } = station;
      const call = station[revision];
      const owned = { session: holder.session, runtime: "codex" };
      const history = { participant: holder.address, query: "unconfirmed", limit: 1 };
      // The station must refuse unsupported selectors before private dispatch.
      expect(
        (await call("bus_owned_addresses", { ...owned, address: holder.address })).isError
      ).toBe(true);
      expect((await call("bus_history", { ...history, t: 1 })).isError).toBe(true);
      expect(calls).toHaveLength(0);
      for (const [name, args, expected] of [
        ["bus_owned_addresses", owned, { addresses: [holder.address] }],
        ["bus_history", history, { messages: [message] }],
      ] as const) {
        const result = await call(name, args);
        expect(result.structuredContent).toEqual(expected);
        expect(result.content).toEqual([
          { type: "text", text: JSON.stringify(result.structuredContent) },
        ]);
      }
      expect(calls).toEqual([
        { name: "bus_owned_addresses", arguments: owned },
        { name: "bus_history", arguments: history },
      ]);
      for (const [name, args, mode] of [
        ["bus_owned_addresses", owned, "extra"],
        ["bus_history", history, "extra"],
        ["bus_owned_addresses", owned, "text"],
        ["bus_peers", {}, "text"],
        ["bus_queries", {}, "text"],
        ["bus_run_query", { name: "history" }, "text"],
        ["bus_attention", holder, "text"],
      ] as const) {
        corruptNext(mode);
        const rejected = await call(name, args);
        expect(rejected).toMatchObject({
          isError: true,
          _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
        });
        expect(rejected.structuredContent).toBeUndefined();
        expect(JSON.stringify(rejected.content)).toContain("invalid tool result");
        expect(JSON.stringify(rejected)).not.toContain("private-");
      }
      expect(calls).toHaveLength(9);
      const refused = await call("bus_history", { query: "refused" });
      expect(refused).toMatchObject({
        isError: true,
        _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
        content: [{ type: "text", text: "Narrow the history request" }],
      });
      expect(refused.structuredContent).toBeUndefined();
    }));

  test(`${revision} preserves Claude join evidence and leaves wake recovery to the hook`, () =>
    withStation(async (station) => {
      const { holder, calls, loseWake, sessionId } = station;
      const call = station[revision];
      const original = sessionId();
      const join = { ...holder, runtime: "claude", cwd: "/fixture" };
      expect((await call("bus_join", { ...join, runtime: "codex" })).isError).toBe(true);
      expect((await call("bus_join", { ...join, codexThreadId: holder.session })).isError).toBe(
        true
      );
      expect((await call("bus_wake", { ...holder })).isError).toBe(true);
      expect(calls).toHaveLength(0);
      const manual = await call("bus_join", { ...join, address: "fixture/unobserved" });
      expect(manual.structuredContent).toMatchObject({ address: "fixture/unobserved" });
      expect(manual.structuredContent).not.toHaveProperty("hooked");
      const observed = await call("bus_join", join);
      expect(observed.structuredContent).toMatchObject({ address: holder.address, hooked: true });

      const before = calls.length;
      const compact = { session: holder.session, fresh: true };
      const failed = await loseWake(call, compact);
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toBeUndefined();
      expect(JSON.stringify(failed)).not.toMatch(/private-|readId|join|fresh|retry|repeat/i);
      expect(calls).toHaveLength(before + 1);
      const ordinary = { session: holder.session };
      const recovered = await call("bus_wake", ordinary);
      expect(recovered.structuredContent).toEqual({
        addresses: ["fixture/replacement"],
        owns: true,
        superseded: false,
      });
      expect(calls.slice(before)).toEqual([
        { name: "bus_wake", arguments: compact },
        { name: "bus_wake", arguments: ordinary },
      ]);
      expect(sessionId()).toBe(original);
    }));

  test(`${revision} recovers keyed calls after loss or inconsistent text and forwards explicit retries unchanged`, () =>
    withStation(async (station) => {
      const { holder, message, uncertain, calls } = station;
      const call = station[revision];
      const keys = new Set<unknown>();
      const publish = {
        from: holder.address,
        session: holder.session,
        to: [message.from],
        body: "hello",
      };
      const activity = { ...holder, activity: "inactive", operation: Bun.randomUUIDv7() };
      for (const [name, args, problem] of [
        // Identical unkeyed requests must receive distinct keys.
        ["bus_read", holder, "lost"],
        ["bus_read", holder, "text"],
        ["bus_wait", holder, "lost"],
        ["bus_wait", holder, "append"],
        ["bus_publish", publish, "lost"],
        ["bus_publish", publish, "text"],
        ["bus_activity", activity, "lost"],
        ["bus_activity", { ...activity, operation: Bun.randomUUIDv7() }, "text"],
      ] as const) {
        const sent = await uncertain(call, name, args, problem);
        const key = sent.readId ?? sent.operation;
        expect(keys.has(key)).toBe(false);
        keys.add(key);
        // Replay only the original arguments and the values disclosed to this client.
        const retryArgs =
          name === "bus_read" || name === "bus_wait"
            ? { ...args, readId: key, maxResultBytes: sent.maxResultBytes }
            : { ...args, operation: key };
        const prior = calls.length;
        const retry = await call(name, retryArgs);
        expect(calls).toHaveLength(prior + 1);
        expect(calls[prior]).toEqual({ name, arguments: sent });
        expect(retry.content).toEqual([
          { type: "text", text: JSON.stringify(retry.structuredContent) },
        ]);
        expect(retry.structuredContent).toMatchObject(
          name === "bus_publish"
            ? { id: key }
            : name === "bus_activity"
              ? { operation: key }
              : { receipt: { readId: key } }
        );
      }
      for (const name of ["bus_read", "bus_wait"]) {
        await uncertain(
          call,
          name,
          { ...holder, readId: Bun.randomUUIDv7(), maxResultBytes: 3500 },
          "lost"
        );
      }
      await uncertain(
        call,
        "bus_publish",
        { ...publish, operation: Bun.randomUUIDv7() },
        "mismatch"
      );
      await uncertain(
        call,
        "bus_activity",
        { ...activity, operation: Bun.randomUUIDv7() },
        "mismatch"
      );
    }));

  test(`${revision} rejects inconsistent ACK text and preserves the original peek for retry`, () =>
    withStation(async (station) => {
      const { holder, calls, uncertain, page, message } = station;
      const call = station[revision];
      const receipt = {
        readId: Bun.randomUUIDv7(),
        from: 0,
        through: 1,
        replayed: false,
        basis: { ledger: page.ledger, t: page.t },
        served: {
          count: 1,
          digest: new Bun.CryptoHasher("sha256").update(JSON.stringify([message.id])).digest("hex"),
        },
      };
      const args = { ...holder, receipt };
      await uncertain(call, "bus_ack", args, "text");
      const retry = await call("bus_ack", args);
      expect(calls).toEqual(Array(2).fill({ name: "bus_ack", arguments: args }));
      expect(retry.structuredContent).toMatchObject({
        receipt: { readId: receipt.readId, from: 0, through: 1 },
      });
      expect(retry.content).toEqual([
        { type: "text", text: JSON.stringify(retry.structuredContent) },
      ]);
    }));

  test(`${revision} cancellation releases only its own private wait and leaves the client usable`, () =>
    withStation(async (station) => {
      const { holder, hold, waits, calls } = station;
      const call = station[revision];
      const first = { ...holder, readId: Bun.randomUUIDv7() };
      const second = { ...holder, address: "fixture/other", readId: Bun.randomUUIDv7() };
      const cancelled = hold(first.readId);
      const sibling = hold(second.readId);
      const controller = new AbortController();
      const deadline = once(AbortSignal.timeout(2500), "abort").then(() => {
        throw new Error("Station waits did not settle.");
      });
      const stopped = call("bus_wait", first, controller.signal).then(
        () => undefined,
        (error: unknown) => error
      );
      const pending = call("bus_wait", second);
      const bothStarted = Promise.all([cancelled.started.promise, sibling.started.promise]);
      try {
        await Promise.race([
          bothStarted,
          pending.then(() => {
            throw new Error("Sibling wait returned before release.");
          }),
          deadline,
        ]);
        controller.abort();
        // Wait for the authority's finalizer while the other call is still blocked.
        expect(await Promise.race([cancelled.interrupted.promise, deadline])).toBe(true);
        const error = await Promise.race([stopped, deadline]);
        if (revision === "july") expect(error).toBe(controller.signal.reason);
        else expect(error).toMatchObject({ code: ErrorCode.RequestTimeout });
        expect([...waits.keys()]).toEqual([second.readId]);
        sibling.release.resolve();
        const result = await Promise.race([pending, deadline]);
        expect(result.structuredContent).toMatchObject({ receipt: { readId: second.readId } });
        expect(await Promise.race([sibling.interrupted.promise, deadline])).toBe(false);
        expect(waits.size).toBe(0);
        const next = { ...holder, readId: Bun.randomUUIDv7() };
        expect((await call("bus_wait", next)).structuredContent).toMatchObject({
          receipt: { readId: next.readId },
        });
        expect(calls).toHaveLength(3);
      } finally {
        controller.abort();
        cancelled.release.resolve();
        sibling.release.resolve();
        await Promise.allSettled([stopped, pending]);
      }
    }));
}
