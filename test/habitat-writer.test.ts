import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, existsSync, openSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { Message, MessageJson } from "@agent-bus/protocol/messages";
import { BUILD } from "@agent-bus/protocol/version";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { defineApp, defineEntrypoint, defineProcessCatalog, startApp } from "@habitat-ai/sdk/app";
import { defineServerLocalPlugin } from "@habitat-ai/sdk/plugins/server/local";
import { createLocalHarness } from "@habitat-ai/sdk/runtime/harnesses/local";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import {
  defineOpenTelemetryNodeRuntimeProvider,
  TelemetryRuntimeResource,
} from "@habitat-ai/sdk/telemetry";
import {
  Cause,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Queue,
  Schema,
  Scope,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { writerTelemetry } from "../apps/agent-bus/runtime/telemetry.ts";
import { serveInputs } from "../apps/agent-bus/src/installation.ts";
import { switchSocket } from "../apps/agent-bus/src/switch-socket.ts";
import type { ServeBinding } from "../resources/installation/contract.ts";
import { CodexError } from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import { appServerQueue, daemonBorrower } from "../resources/native/providers/codex/connections.ts";
import { openFluree } from "../resources/store/providers/fluree/adapter.ts";
import { flureeProvider } from "../resources/store/providers/fluree/index.ts";
import { storeResource } from "../resources/store/runtime.ts";
import { modernHttp } from "../scripts/private-modern-http.ts";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import { makeLedger } from "../services/bus/src/service/middleware/stores.ts";
import { scanWake } from "../services/bus/src/service/model/policy/wake-scan.ts";
import { helperDescriptor } from "./codex-home-writer.ts";
import { daemonFixture } from "./delivery.ts";
import { boundary } from "./fluree-boundary.ts";
import { flureeFetch, freshLedger, insertRaw } from "./fluree-server.ts";
import { verifyServeHistory } from "./installation-fixture.ts";
import { alive, childrenOf, exitsWithin, killOwned, ownership } from "./processes.ts";
import { createFixtureLedger, fixtureAttach } from "./serve-binding-fixture.ts";
import { KILL_AFTER_MS, spawnSupervised } from "./supervised.ts";

import { testDirectory } from "./temporary.ts";

const cli = [
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
];

// The parent may be forwarding this writer's Fluree requests while lsof runs.
async function writerPort(pid: number, supervisor: number, timeout: number) {
  const listener = Bun.spawn(
    ["lsof", "-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-FRn"],
    { stdout: "pipe", stderr: "ignore", timeout }
  );
  const [code, output] = await Promise.all([listener.exited, listener.stdout.text()]);
  if (code === 1 && !output) return undefined;
  if (code !== 0) throw new Error(`Writer listener lookup failed (lsof exit ${code}).`);
  const fields = output.split("\n");
  const addresses = fields.filter((field) => field.startsWith("n"));
  const port = /^n127\.0\.0\.1:(\d+)$/.exec(addresses[0] ?? "")?.[1];
  if (!fields.includes(`R${supervisor}`) || addresses.length !== 1 || !port)
    throw new Error("Expected one loopback listener owned by the supervised writer.");
  return port;
}

async function start(
  env: Record<string, string> & { HOME: string },
  owned: ReturnType<typeof ownership>,
  codex = "/usr/bin/false",
  inventory?: string[]
) {
  const server = owned.supervisor(
    spawnSupervised([...cli, "serve", "--codex", codex], {
      cwd: env.HOME,
      env,
      stdout: inventory ? "pipe" : "ignore",
      stderr: inventory ? "pipe" : "ignore",
    })
  );
  // Drain both pipes before polling. Keep only selection, inventory and addresses deferred before helper launch.
  let helperSelected = false;
  const helperDeferrals = new Set<string>();
  const drained = Promise.all(
    [server.stdout, server.stderr].map(async (stream) => {
      if (!stream || !inventory) return;
      for await (const line of createInterface({ input: Readable.from(stream) })) {
        const text = Bun.stripANSI(line);
        if (text.endsWith("Codex Desktop helper admission selected")) helperSelected = true;
        const deferred = /Codex wake deferred for ([^:]+): Codex helper admission deferred$/.exec(
          text
        );
        if (deferred?.[1]) helperDeferrals.add(deferred[1]);
        const match =
          /\b(INFO|WARN)\b.*?(Codex (?:Desktop inventory|enrollment unavailable).*)$/.exec(text);
        if (match) inventory.push(match[1] + " " + match[2]);
      }
    })
  );
  let writer;
  let port: string | undefined;
  let last = "no writer child observed";
  const deadline = Date.now() + 10_000;
  const remaining = () => Math.max(0, deadline - Date.now());
  const running = () => server.exitCode === null && server.signalCode === null;
  while (remaining() > 0 && running()) {
    await Bun.sleep(Math.min(50, remaining()));
    if (!running() || remaining() <= 0) break;
    if (!writer) {
      [writer] = childrenOf(server.pid);
      if (!writer) continue;
      owned.process(writer);
    }
    if (inventory?.length === 0) {
      last = "no Desktop inventory outcome";
      continue;
    }
    if (!port) {
      last = "no TCP listener observed";
      const timeout = Math.min(2000, remaining());
      if (!timeout) break;
      port = await writerPort(writer.pid, server.pid, timeout);
      if (!port) continue;
    }
    // Effect binds with a temporary 503 handler before installing the router.
    if (!running() || remaining() <= 0) break;
    const signal = AbortSignal.timeout(remaining());
    let response: Response;
    let body: string;
    try {
      response = await fetch(`http://127.0.0.1:${port}/health`, { redirect: "manual", signal });
      body = await response.text();
    } catch {
      if (!signal.aborted) throw new Error("Writer health request failed.");
      last = "health request timed out";
      break;
    }
    if (response.status === 503 && body === "service unavailable") {
      last = "health returned 503";
      continue;
    }
    if (response.status !== 200 || body !== "ok")
      throw new Error(`Unexpected writer health response (HTTP ${response.status}).`);
    last = "health returned 200 ok";
    if (!running() || remaining() <= 0) break;
    const client = modernHttp(
      `http://127.0.0.1:${port}/mcp`,
      "writer-test",
      {},
      {
        name: "agent-bus",
        version: BUILD,
      }
    );
    const call = (name: string, args: object) => client.callTool({ name, arguments: args });
    const ok = async (name: string, args: object) => {
      const result = await call(name, args);
      if (result.isError || !result.structuredContent) throw new Error(`${name} failed`);
      return result.structuredContent;
    };
    return {
      server,
      writer,
      call,
      ok,
      port,
      drained,
      helperDeferrals,
      helperSelected: () => helperSelected,
      listTools: client.listTools,
    };
  }
  const reason = running() ? "deadline" : `supervisor exit ${server.exitCode ?? server.signalCode}`;
  throw new Error(`Writer startup failed (${reason}, ${last}).`);
}

const labels = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    value: Schema.Struct({ stringValue: Schema.String }),
  })
);
const packet = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      resourceSpans: Schema.Array(
        Schema.Struct({
          resource: Schema.Struct({ attributes: labels }),
          scopeSpans: Schema.Array(
            Schema.Struct({
              spans: Schema.Array(
                Schema.Struct({
                  name: Schema.String,
                  traceId: Schema.String,
                  spanId: Schema.String,
                  parentSpanId: Schema.optionalKey(Schema.String),
                  kind: Schema.Number,
                  attributes: labels,
                  startTimeUnixNano: Schema.String,
                  endTimeUnixNano: Schema.String,
                  status: Schema.Struct({ code: Schema.Number }),
                })
              ),
            })
          ),
        })
      ),
    })
  )
);

function orderedSpans(batches: string[]) {
  const spans = batches.flatMap((batch) =>
    packet(batch).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((scope) => scope.spans))
  );
  return spans.sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
}

function checkHistoryTraces(batches: string[]) {
  // A search can cross export batches. Associate the provider spans with their own request.
  const spans = orderedSpans(batches);
  const attr = (span: (typeof spans)[number], key: string) =>
    span.attributes.find((a) => a.key === key)?.value.stringValue;
  const calls = spans.filter(
    (span) => span.name === "service.operation" && attr(span, "rpc.method") === "queries.history"
  );
  const paths = calls.map(({ traceId }) =>
    spans
      .filter((span) => span.traceId === traceId && span.name === "QueryGateway.jsonld")
      .map((span) => [attr(span, "query.stage"), attr(span, "query.scope")])
  );
  expect(paths[0]).toEqual([["rank", "unfiltered"]]);
  expect(paths.slice(-4)).toEqual([
    [["history", "unfiltered"]],
    [
      ["rank", "unfiltered"],
      ["encodings", "unfiltered"],
    ],
    [["history", "participant"]],
    [
      ["rank", "participant"],
      ["encodings", "participant"],
    ],
  ]);
}

test("only omission disables the Codex owner check at writer startup", async () => {
  const installation = randomUUID();
  const fluree = { url: "http://127.0.0.1:8095", ledger: "test:main" };
  const inputs = (selection: unknown) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = JSON.stringify({ fluree, codexOwnerInstance: selection });
      return yield* serveInputs.pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            exists: (path) => Effect.succeed(path.endsWith("config.json")),
            lstat: () => fs.lstat(import.meta.path),
            readFileString: (path) =>
              Effect.succeed(path.endsWith("installation-id") ? installation : config),
          })
        )
      );
    }).pipe(Effect.provide(BunFileSystem.layer), Effect.runPromise);
  expect((await inputs(undefined)).codexOwnerInstance).toBeUndefined();
  expect((await inputs("primary")).codexOwnerInstance).toBe("primary");
  expect((await inputs(null)).codexOwnerInstance).toBe("");
});

test("only configured writer aliases can label telemetry, and only with a valid port", () => {
  for (const host of ["pro", undefined, "MINI", "private-device.local", 1]) {
    const config = writerTelemetry({ port: 14318, host });
    if (!config.enabled) throw new Error("A host label must not disable a valid collector");
    expect(config.defaultAttributes).toEqual(host === "pro" ? { "host.name": "pro" } : {});
    expect(config.exportedAttributePaths.includes("host.name")).toBe(host === "pro");
  }
  expect(writerTelemetry({ host: "mini" }).enabled).toBe(false);
});

// Run the native provider under Habitat's writer exporter without starting a delivery loop.
async function traceNative(port: number, run: Effect.Effect<void, CodexError>) {
  const checked = Promise.withResolvers<Exit.Exit<void, unknown>>();
  const local = defineServerLocalPlugin({
    capability: "native-trace-test",
    services: {},
    resourceRequirements: [
      requireResource({ resource: TelemetryRuntimeResource, reason: "Trace native operations" }),
    ],
    subscribe: () => Effect.acquireRelease(Queue.sliding<void>(1), Queue.shutdown),
    run: () =>
      run.pipe(
        Effect.exit,
        Effect.tap((exit) => Effect.sync(() => checked.resolve(exit)))
      ),
  });
  const app = defineApp({ id: "agent-bus", plugins: [local] });
  const { writer } = defineProcessCatalog({
    writer: { id: "writer", roles: ["server"], pluginIdentities: [{ pluginId: local.id }] },
  });
  const started = await startApp(
    defineEntrypoint({
      id: "writer",
      app,
      process: writer,
      profile: defineRuntimeProfile({
        id: "writer",
        harnesses: ["local"],
        configSources: [{ kind: "memory" }],
        providers: [
          providerSelection({
            provider: defineOpenTelemetryNodeRuntimeProvider({
              releaseDeadline: () => ({ deadlineMonotonicMilliseconds: performance.now() + 1500 }),
            }),
            config: { kind: "runtime.config", key: "telemetry" },
          }),
        ],
      }),
      identity: {
        app: app.id,
        process: writer.id,
        entrypoint: "writer",
        deployment: "test",
        source: "fixture",
      },
    }),
    {
      sources: { appRoot: import.meta.dir, memory: { telemetry: writerTelemetry({ port }) } },
      integrations: [{ surface: "server/local", harness: createLocalHarness({ id: "local" }) }],
      finalization: { policy: "waitForNativeStop", deadlineMs: 5000 },
    }
  );
  try {
    const result = await Effect.runPromise(
      Effect.promise(() => checked.promise).pipe(Effect.timeout("8 seconds"))
    );
    if (Exit.isFailure(result)) throw Cause.squash(result.cause);
  } finally {
    await started.stop();
  }
}

function nativeCollector() {
  const wire: string[] = [];
  const batches: string[] = [];
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      wire.push(JSON.stringify(request.headers.toJSON()), body);
      if (new URL(request.url).pathname === "/v1/traces") batches.push(body);
      return Response.json({});
    },
  });
  return { collector, wire, batches };
}

test("the writer exports only an observed active-writer refusal on Codex.resume", async () => {
  const key = "codex.resume.refusal";
  const thread = randomUUID();
  const marker = "private-refusal-marker";
  const { collector, wire, batches } = nativeCollector();
  try {
    if (!collector.port) throw new Error("The trace collector did not bind a TCP port");
    const home = await realpath(await mkdtemp("/tmp/ab-resume-"));
    try {
      const { standIn, refuse } = daemonFixture(() => home);
      const conflict = refuse(`thread ${thread} already has an active writer ${marker}`);
      const sent = Promise.withResolvers<void>();
      const run = Effect.gen(function* () {
        const serve = (listing = false) =>
          Effect.acquireRelease(
            Effect.sync(() =>
              standIn(
                (_, count) => {
                  if (count === 1) return conflict;
                  if (count === 2) return refuse("overloaded");
                  sent.resolve();
                  return "silent";
                },
                undefined,
                listing ? conflict : undefined
              )
            ),
            (server) => Effect.promise(() => server.stop())
          );
        const scope = yield* Effect.scope;
        const connect = (socket: string) =>
          daemonBorrower({
            home,
            socket,
            scope,
            start: Effect.fail(new CodexError({ method: "start", message: "unexpected start" })),
          });
        const server = yield* serve();
        const daemon = connect(server.socket);
        expect(yield* daemon.borrow(thread)).toBe("held");
        expect(yield* Effect.result(daemon.borrow(thread))).toMatchObject({
          _tag: "Failure",
          failure: { method: "thread/resume", message: "overloaded" },
        });

        const caller = yield* Effect.forkChild(daemon.borrow(thread));
        yield* Effect.promise(() => sent.promise);
        yield* Fiber.interrupt(caller);
        expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true);
        expect(daemon.blocked?.(thread)).toBe("pending");
        server.late[0]!(conflict);
        yield* server.disconnected;
        expect(daemon.blocked?.(thread)).toBeUndefined();
        expect(server.requests.filter((r) => r.method === "thread/resume")).toHaveLength(3);
        expect(server.requests.some((r) => r.method === "thread/unsubscribe")).toBe(false);

        // An active-writer message from discovery is a failed listing.
        const listing = yield* serve(true);
        expect(yield* Effect.result(connect(listing.socket).borrow(thread))).toMatchObject({
          _tag: "Failure",
          failure: { method: "thread/loaded/list" },
        });
        expect(listing.requests.some((r) => r.method === "thread/resume")).toBe(false);
        yield* Effect.annotateCurrentSpan(key, marker).pipe(Effect.withSpan("Bus.originFor"));
      });
      await traceNative(collector.port, Effect.scoped(run));

      const raw = wire.join("\n");
      for (const privateValue of [
        thread,
        home,
        marker,
        "already has an active writer",
        "overloaded",
      ])
        expect(raw.includes(privateValue)).toBe(false);
      const spans = orderedSpans(batches);
      const attempts = spans.filter((span) => span.name === "Codex.resume");
      expect(attempts).toHaveLength(4);
      expect(attempts[0]?.status.code).toBe(2);
      expect(spans.filter((span) => span.name === "Bus.originFor")).toHaveLength(1);
      expect(
        spans.flatMap((span) =>
          span.attributes
            .filter((a) => a.key === key)
            .map((a) => [span.spanId, a.value.stringValue])
        )
      ).toEqual([[attempts[0]!.spanId, "active_writer"]]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  } finally {
    await collector.stop(true);
  }
}, 20_000);

test("only confirmed list replies mark Codex.listPages, even when thread/read looks identical", async () => {
  const home = await realpath(testDirectory("queue-trace-"));
  const bin = join(home, "codex");
  const thread = randomUUID();
  const cursor = "private-page-cursor";
  const key = "codex.queue.refusal";
  const archived = `session ${thread} is archived. Run \`codex unarchive ${thread}\` to unarchive it first.`;
  const short = `no rollout found for thread id ${thread}`;
  const missing = `failed to read thread: invalid thread-store request: ${short}`;
  const wrong = archived.replace("unarchive " + thread, "unarchive another-thread");
  const list = "thread/queue/list";
  const replies = [
    [list, null, { error: { code: -32600, message: archived } }],
    [list, null, { result: { data: [], nextCursor: cursor } }],
    [list, cursor, { error: { code: -32603, message: missing } }],
    [list, null, { error: { code: -32600, message: wrong } }],
    [list, null, { error: { code: -32603, message: archived } }],
    [list, null, { error: { code: -32603, message: short } }],
    [list, null, { error: { message: missing } }],
    [list, null, { result: { data: [] } }],
    ["thread/read", null, { error: { code: -32603, message: missing } }],
  ];
  await writeFile(
    bin,
    `#!${process.execPath}
const replies = ${JSON.stringify(replies)};
for await (const line of console) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    console.log(JSON.stringify({id, result: {codexHome: process.env.CODEX_HOME}}));
    continue;
  }
  const [expected, cursor, reply] = replies.shift();
  if (method !== expected || params.threadId !== ${JSON.stringify(thread)} || (params.cursor ?? null) !== cursor) process.exit(1);
  console.log(JSON.stringify({id, ...reply}));
}
`,
    { mode: 0o700 }
  );
  const gate = makeAdmission({
    current: () => true,
    enter: () => true,
    leave: () => {},
    reserve: () => false,
    accepted: () => {},
    refused: () => {},
    removed: () => {},
    needsHistory: () => true,
  });
  const run = Effect.gen(function* () {
    const queue = yield* appServerQueue(bin, home, Duration.seconds(2), gate);
    for (const message of [archived, missing, wrong, archived, short, missing, missing]) {
      expect(yield* Effect.result(queue.list(thread))).toMatchObject({
        _tag: "Failure",
        failure: { method: list, message },
      });
    }
    yield* Effect.annotateCurrentSpan(key, cursor).pipe(Effect.withSpan("Bus.originFor"));
  });
  const { collector, wire, batches } = nativeCollector();
  try {
    if (!collector.port) throw new Error("The trace collector did not bind a TCP port");
    await traceNative(collector.port, Effect.scoped(run));
    const raw = wire.join("\n");
    for (const value of [home, thread, cursor, "another-thread", "is archived", "no rollout found"])
      expect(raw.includes(value)).toBe(false);
    const spans = orderedSpans(batches);
    const pages = spans.filter((span) => span.name === "Codex.listPages");
    // The last listing succeeds. Only its subsequent history read fails.
    expect(pages.map((span) => span.status.code)).toEqual([2, 2, 2, 2, 2, 2, 0]);
    expect(spans.some((span) => span.name === "Bus.originFor")).toBe(true);
    expect(
      spans.flatMap((span) =>
        span.attributes.filter((a) => a.key === key).map((a) => [span.spanId, a.value.stringValue])
      )
    ).toEqual([
      [pages[0]!.spanId, "archived"],
      [pages[1]!.spanId, "no_rollout"],
    ]);
  } finally {
    await collector.stop(true);
  }
}, 20_000);

function checkTraces(batches: string[], expected: string[], read: "peek" | "consume") {
  const instances = new Set<string>();
  const admissions = new Set<string>();
  const publications = new Set<string>();
  const reads = new Set<string>();
  const scans = new Set<string>();
  const exported = [];
  const outcomes = new Set<string>();
  for (const body of batches) {
    for (const { resource, scopeSpans } of packet(body).resourceSpans) {
      const attributes = Object.fromEntries(
        resource.attributes.map(({ key, value }) => [key, value.stringValue])
      );
      expect(attributes).toEqual({
        "service.name": "agent-bus",
        "service.version": BUILD,
        "service.instance.id": expect.any(String),
        "habitat.process.role": "writer",
        "host.name": "mini",
      });
      instances.add(attributes["service.instance.id"]!);
      for (const { spans } of scopeSpans) {
        // The writer traces ledger work without a client span for each HTTP request.
        expect(spans.some((span) => span.kind === 3)).toBe(false);
        exported.push(...spans);
        for (const span of spans) {
          const method = span.attributes.find(({ key }) => key === "rpc.method")?.value.stringValue;
          if (BigInt(span.endTimeUnixNano) <= BigInt(span.startTimeUnixNano)) continue;
          if (span.name === "Ledger.admit") admissions.add(span.traceId);
          if (span.name === "Ledger.mailboxEvidenceAt") {
            const range = span.attributes.find(({ key }) => key === "mailbox.range");
            const age = span.attributes.find(({ key }) => key === "mailbox.request_age");
            if (range?.value.stringValue === "1-500" && !age) scans.add(span.traceId);
          }
          if (span.name === "service.operation" && method) {
            outcomes.add(method + " " + span.status.code);
            if (method === "mailbox.read" && span.status.code === 0) reads.add(span.traceId);
            if (method === "messaging.publish" && span.status.code === 0)
              publications.add(span.traceId);
          }
        }
      }
    }
  }
  expect([...outcomes]).toEqual(expect.arrayContaining(expected));
  expect(reads.size).toBe(1);
  const root = exported.find((s) => s.name === "Bus.read" && reads.has(s.traceId));
  if (!root) throw new Error("Missing owner read");
  expect(scans.has(root.traceId)).toBe(true);
  const direct = exported.filter(
    (s) => s.traceId === root.traceId && s.parentSpanId === root.spanId
  );
  expect(direct.some((s) => s.name === "Ledger.presenceAt")).toBe(true);
  const pending = direct.find((s) => s.name === "Bus.pending");
  if (!pending) throw new Error("Missing pending scan");
  // Join, wait and peek must not be mistaken for an acknowledgement.
  const stages = exported
    .filter((s) => s.name.startsWith("Ledger.ack."))
    .sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
  expect(stages.map((s) => s.name)).toEqual(
    read === "peek" ? [] : ["Ledger.ack.inspect", "Ledger.ack.update", "Ledger.ack.settle"]
  );
  let previous = BigInt(pending.endTimeUnixNano);
  for (const stage of stages) {
    expect(direct).toContain(stage);
    expect(stage.attributes).toEqual([]);
    expect(BigInt(stage.startTimeUnixNano)).toBeGreaterThanOrEqual(previous);
    previous = BigInt(stage.endTimeUnixNano);
    expect(previous).toBeGreaterThan(BigInt(stage.startTimeUnixNano));
  }
  expect(previous).toBeLessThanOrEqual(BigInt(root.endTimeUnixNano));
  if (expected.includes("messaging.publish 0"))
    expect([...publications].filter((id) => admissions.has(id))).toHaveLength(2);
  expect(instances.size).toBe(1);
  return [...instances][0];
}

test("serve ends a subscribed wait, drains a publish with a silent client and preserves mail on restart", async () => {
  const ledger = await freshLedger("writer-stop");
  const pin = await createFixtureLedger(ledger);
  const home = await mkdtemp(join(tmpdir(), "agent-bus-writer-"));
  const owned = ownership();
  const batches: string[] = [];
  const headers: string[] = [];
  let stall = false;
  let idle: Socket | undefined;
  const arrived = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  let hold = false;
  const relay = boundary(ledger.url, {
    beforeUpdate: async () => {
      if (!hold) return;
      hold = false;
      arrived.resolve();
      await commit.promise;
    },
  });
  const release = Promise.withResolvers<void>();
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/traces" || request.method !== "POST")
        return new Response(null, { status: 404 });
      headers.push(JSON.stringify(request.headers.toJSON()));
      batches.push(await request.text());
      if (stall) await release.promise;
      return Response.json({});
    },
  });
  try {
    const bus = join(home, "bus");
    const env = { HOME: home, PATH: "/usr/bin:/bin", AGENT_BUS_DIR: bus, AGENT_BUS_PORT: "0" };
    // Keep the event loop available to forward the binding checks through the relay.
    const run = (args: string[]) =>
      Bun.spawn([...cli, ...args], { cwd: home, env, timeout: 10_000, stdout: "ignore" }).exited;
    expect(await run(["initialize-installation"])).toBe(0);
    const id = await readFile(join(bus, "installation-id"), "utf8");
    const { ledger: name, token } = ledger;
    await writeFile(
      join(bus, "config.json"),
      JSON.stringify({
        writerTracePort: collector.port,
        writerTraceHost: "mini",
        batchUnfilteredMailboxHistory: true,
        fluree: { url: relay.url, ledger: name },
      })
    );
    await writeFile(join(bus, "fluree-token"), token, { mode: 0o600 });
    expect(await run(fixtureAttach(id, pin))).toBe(0);

    const { server, call, ok, port } = await start(env, owned);
    const reader = { address: "fixture/wait", session: "synthetic-waiting-session" };
    const neighbor = { address: "fixture/other", session: "other" };
    const sender = { address: "fixture/sender", session: "sender" };
    const joining = { runtime: "other", cwd: home };
    for (const owner of [reader, neighbor, sender]) await ok("bus_join", { ...owner, ...joining });

    // The wait count alone rises before the first read. Only a second read
    // from the change stream can advance this owner's last call while idle.
    const observe = async (previous?: string) => {
      const deadline = Date.now() + 4000;
      do {
        const refused = await call("bus_join", {
          ...joining,
          address: reader.address,
          session: "probe",
        });
        expect(refused.isError).toBe(true);
        const text = JSON.stringify(refused.content);
        const last = /last call ([^;]+);/.exec(text)?.[1];
        if (
          last &&
          last !== previous &&
          text.includes(previous === undefined ? "no wait open" : "a wait open now")
        )
          return last;
        await Bun.sleep(25);
      } while (Date.now() < deadline);
      throw new Error("The open wait did not observe the change.");
    };
    const term = "privatequerymarker";
    await ok("bus_history", { query: term, limit: 1 });
    const before = await observe();
    let settled = false;
    const waiting = Promise.allSettled([ok("bus_wait", { ...reader, timeoutSeconds: 25 })]).then(
      ([result]) => {
        settled = true;
        return result;
      }
    );
    const first = await observe(before);
    const operation = Bun.randomUUIDv7();
    await ok("bus_publish", {
      from: sender.address,
      session: sender.session,
      operation,
      to: [neighbor.address],
      subject: term,
      body: "private-pending-message",
    });
    // A new index can briefly return no matches. Wait only on an empty result.
    for (let attempt = 0; attempt < 50; attempt++) {
      const { messages } = await ok("bus_history", { query: term, limit: 1 });
      if (!Array.isArray(messages) || messages.length !== 0) break;
      await Bun.sleep(100);
    }
    for (const participant of [undefined, neighbor.address]) {
      for (const query of [undefined, term]) {
        expect(await ok("bus_history", { participant, query, limit: 1 })).toMatchObject({
          messages: [{ id: operation }],
        });
      }
    }
    await ok("bus_attention", neighbor);
    expect(await ok("bus_read", { ...neighbor, peek: true })).toMatchObject({
      messages: [{ id: operation, body: "private-pending-message" }],
    });
    // Leave a connected client silent through shutdown. A completed HTTP
    // keep-alive alone closes immediately and would miss the drain timeout.
    idle = createConnection(Number(port), "127.0.0.1");
    await once(idle, "connect");
    await observe(first);

    // Hold the publish after the writer has submitted its transaction. The
    // empty wait response tells us shutdown has begun before we let it commit.
    const send = {
      from: sender.address,
      session: sender.session,
      operation: Bun.randomUUIDv7(),
      to: [neighbor.address],
      body: "private-draining-message",
    };
    hold = true;
    const publishing = ok("bus_publish", send);
    await Promise.race([
      arrived.promise,
      publishing.then(() => {
        throw new Error("Publish bypassed the held update");
      }),
      Bun.sleep(4000).then(() => {
        throw new Error("Publish did not reach Fluree");
      }),
    ]);
    expect(idle.destroyed).toBe(false);
    expect(settled).toBe(false);
    const closedByWriter = once(idle, "close");
    const stopping = performance.now();
    server.kill("SIGTERM");
    const result = await waiting;
    commit.resolve();
    const [published, code] = await Promise.all([publishing, server.exited, closedByWriter]);
    expect(performance.now() - stopping).toBeLessThan(KILL_AFTER_MS);
    expect([0, 130]).toContain(code); // BunRuntime maps interruption-only exits to 130.
    expect(published.id).toBe(send.operation);
    expect(result).toMatchObject({
      status: "fulfilled",
      value: { messages: [], nextReadId: expect.any(String) },
    });
    checkHistoryTraces(batches);
    const firstInstance = checkTraces(
      batches,
      [
        "mailbox.attention 0",
        "mailbox.read 0",
        "membership.join 0",
        "membership.join 2",
        "messaging.publish 0",
        "queries.history 0",
        "wake.reconcile 0",
      ],
      "peek"
    );
    const flushed = batches.length;
    stall = true;
    const reopened = await start(env, owned);
    expect(await reopened.ok("bus_read", neighbor)).toMatchObject({
      messages: [
        { id: operation, body: "private-pending-message" },
        { id: send.operation, body: send.body },
      ],
    });
    const updates = relay.updates();
    expect(await reopened.ok("bus_publish", send)).toMatchObject({
      id: send.operation,
      ts: published.ts,
      replayed: true,
    });
    expect(relay.updates()).toBe(updates);
    const closeAt = performance.now();
    reopened.server.kill("SIGTERM");
    expect([0, 130]).toContain(await reopened.server.exited);
    expect(performance.now() - closeAt).toBeLessThan(KILL_AFTER_MS);
    expect(checkTraces(batches.slice(flushed), ["mailbox.read 0"], "consume")).not.toBe(
      firstInstance
    );
    // Scan the whole wire, including errors and events, without printing it on failure.
    const wire = [...headers, ...batches].join("\n");
    for (const marker of [
      term,
      reader.session,
      reader.address,
      neighbor.address,
      sender.address,
      home,
      token,
      operation,
      send.operation,
      send.body,
      "private-pending-message",
      "last call ",
      "authorization",
    ])
      expect(wire.includes(marker)).toBe(false);
  } finally {
    commit.resolve();
    idle?.destroy();
    release.resolve();
    await relay.stop();
    await collector.stop(true);
    try {
      await owned.stop();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}, 45_000);

test("the switch socket admits commands only while mounted and drains a lost reply", async () => {
  const root = await mkdtemp("/tmp/bus-drain-");
  const unix = join(root, "control.sock");
  const send = (signal?: AbortSignal) =>
    fetch("http://localhost/switch", {
      unix,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instanceId: "main",
        oldGenerationId: "g1",
        attemptId: "a",
        action: "hold",
      }),
      signal: signal ?? AbortSignal.timeout(2000),
    });
  const outer = Scope.makeUnsafe();
  const inner = Scope.makeUnsafe();
  const started = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  try {
    const mount = await Effect.runPromise(Scope.provide(outer)(switchSocket(root)));
    const unavailable = await send();
    expect(unavailable.status).toBe(503);
    await unavailable.body?.cancel();
    await Effect.runPromise(
      Scope.provide(inner)(
        mount(async (request) => {
          started.resolve(request.signal);
          await release.promise;
          return Response.json({ phase: "held" });
        })
      )
    );
    const abort = new AbortController();
    const lost = send(abort.signal).catch(() => undefined);
    const admitted = await Promise.race([
      started.promise,
      lost.then(() => {
        throw new Error("Command was not admitted");
      }),
    ]);
    abort.abort();
    let closed = false;
    const closing = Effect.runPromise(Scope.close(inner, Exit.void)).then(() => {
      closed = true;
    });
    const refused = await send();
    expect(refused.status).toBe(503);
    await refused.body?.cancel();
    expect(closed).toBe(false);
    release.resolve();
    await closing;
    expect(await lost).toBeUndefined();
    expect(admitted.aborted).toBe(false);
  } finally {
    release.resolve();
    await Effect.runPromise(Scope.close(inner, Exit.void));
    await Effect.runPromise(Scope.close(outer, Exit.void));
    await rm(root, { recursive: true, force: true });
  }
});

// Independent test endpoints. Closing the test process also closes the surviving
// helper's input, even when the writer and its stdin have already disappeared.
async function fixtureSocket(path: string, accept: (socket: Socket) => void) {
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => clients.delete(socket));
    accept(socket);
  });
  server.listen(path);
  await once(server, "listening");
  try {
    await chmod(path, 0o600);
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    async [Symbol.asyncDispose]() {
      for (const socket of clients) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type RetirementCase = { caseId: string; cohortId: string };
const hexId = () => randomBytes(32).toString("hex");
const caseOf = (reply: Record<string, unknown>) => {
  expect(reply.phase).toBe("unknown");
  expect(reply).not.toHaveProperty("receipt");
  return Schema.decodeUnknownSync(
    Schema.Struct({
      caseId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
      cohortId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
    })
  )(reply);
};

// A challenge belongs to one connection. Record exactly which decision boundary
// the real writer reached, without relying on assertions inside socket callbacks.
async function retirementGuard(root: string, scope: object) {
  type Decision = "wrong" | "duplicate" | "oversize" | "disconnect" | "withhold" | "commit";
  const withheld = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const grants = new Map<string, { binding: RetirementCase; decision: Decision }>();
  const steps: string[] = [];
  const endpoint = await fixtureSocket(join(root, "retirement.sock"), (socket) => {
    const lines = createInterface({ input: socket });
    // A client can close as soon as it rejects a malformed guard frame.
    lines.on("error", () => socket.destroy());
    let binding: RetirementCase | undefined;
    let phase = "begin";
    const reject = () => {
      steps.push("invalid");
      socket.destroy();
    };
    lines.on("line", (line) => {
      try {
        const input = JSON.parse(line);
        if (phase === "begin") {
          const grant = grants.get(input.challenge);
          if (!grant) {
            steps.push("denied");
            return socket.destroy();
          }
          grants.delete(input.challenge);
          binding = grant.binding;
          if (
            !isDeepStrictEqual(input, {
              version: 1,
              action: "begin",
              ...scope,
              ...binding,
              challenge: input.challenge,
            })
          )
            return reject();
          steps.push("begin");
          phase = grant.decision;
          const frame = JSON.stringify({ phase: "guarded", ...binding });
          if (phase === "wrong")
            socket.write(
              JSON.stringify({ phase: "guarded", ...binding, cohortId: hexId() }) + "\n"
            );
          else if (phase === "duplicate")
            socket.write('{"phase":"guarded",' + frame.slice(1) + "\n");
          else if (phase === "oversize") socket.write(frame.padEnd(8192) + "\n");
          else socket.write(frame + "\n");
        } else if (phase === "done") {
          if (!isDeepStrictEqual(input, { action: "done", ...binding })) return reject();
          steps.push("done");
          done.resolve();
          phase = "closed";
          socket.end();
        } else {
          if (!isDeepStrictEqual(input, { action: "ready", ...binding })) return reject();
          steps.push("ready");
          if (phase === "withhold") return withheld.resolve();
          if (phase === "disconnect") return socket.destroy();
          if (phase !== "commit") return reject();
          steps.push("commit");
          phase = "done";
          socket.write(JSON.stringify({ phase: "commit", ...binding }) + "\n");
        }
      } catch {
        reject();
      }
    });
  });
  return {
    ...endpoint,
    withheld: withheld.promise,
    done: done.promise,
    steps,
    issue(binding: RetirementCase, decision: Decision = "commit") {
      const challenge = hexId();
      grants.set(challenge, { binding, decision });
      return { ...binding, challenge };
    },
  };
}

// Darwin open(2) lock flags. A fresh description must specifically contend
// with the inherited lock. A missing file or permission error is a test failure.
function lockAvailable(path: string, mode: "shared" | "exclusive") {
  const lock = mode === "shared" ? 0x10 : 0x20;
  try {
    closeSync(
      openSync(path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW | lock)
    );
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EAGAIN") return false;
    throw error;
  }
}

// Read only after the writer has stopped. A receipt alone cannot tell us which input survived.
function retainedHome(root: string, key = "main") {
  const db = new Database(join(root, "sender.sqlite"), { readonly: true, strict: true });
  try {
    const row = db
      .query<{ value: string }, [string]>("SELECT value FROM records WHERE key=?")
      .get(key);
    if (!row) throw new Error("Missing retained home");
    return JSON.parse(row.value);
  } finally {
    db.close();
  }
}

function retainedSubmissions(root: string): unknown {
  return retainedHome(root).submissions;
}

test(
  "interrupted inspection retains the same attempt and manual mail",
  () => checkResidentSwitch("interrupted"),
  30_000
);

test(
  "an orphaned recovery reader retains exclusive admission and the original add",
  () => checkResidentSwitch("lost"),
  45_000
);

async function nativeInstallation(
  home: string,
  settings: { codexSwitch: true } | { codexDesktops: true }
) {
  const ledger = await freshLedger("writer-native");
  const pin = await createFixtureLedger(ledger);
  const bus = join(home, "bus");
  const env = { HOME: home, PATH: "/usr/bin:/bin", AGENT_BUS_DIR: bus, AGENT_BUS_PORT: "0" };
  const run = (args: string[]) =>
    Bun.spawnSync([...cli, ...args], { cwd: home, env, timeout: 5000 }).exitCode;
  expect(run(["initialize-installation"])).toBe(0);
  const installation = (await readFile(join(bus, "installation-id"), "utf8")).trim();
  const { url, ledger: name, token } = ledger;
  await writeFile(
    join(bus, "config.json"),
    JSON.stringify({ fluree: { url, ledger: name }, ...settings })
  );
  await writeFile(join(bus, "fluree-token"), token, { mode: 0o600 });
  expect(run(fixtureAttach(installation, pin))).toBe(0);

  return { env, bus, installation };
}

test("the resident writer checks helper admission before launch and Desktop ownership before posting", async () => {
  const home = await realpath(await mkdtemp("/tmp/bus-desktops-"));
  const owned = ownership();
  try {
    const slot = async (instanceId: string, dir: string) => {
      const path = join(home, dir);
      await mkdir(path, { mode: 0o700 });
      return { instanceId, home: path, oldGenerationId: "one", aliases: [] };
    };
    const a = await slot("main", ".codex");
    const b = await slot("studio", ".studio");
    const state = join(home, "Library/Application Support/CodexInstanceManager");
    await mkdir(state, { recursive: true, mode: 0o700 });
    const main = helperDescriptor(state, a.instanceId, a.home);
    const studio = helperDescriptor(state, b.instanceId, b.home);
    const { bus, env, installation } = await nativeInstallation(home, { codexDesktops: true });
    const root = join(bus, "codex-desktops");
    const bin = join(home, "codex");
    const manager = join(home, ".local/bin/codex-instance-manager");
    const trace = join(home, "requests");
    const log = () => readFile(trace, "utf8");
    const left = { address: "fixture/left", session: randomUUID() };
    const right = { address: "fixture/right", session: randomUUID() };
    const sender = { address: "fixture/sender", session: "sender" };
    const open = async (expected = "INFO Codex Desktop inventory loaded at first reconcile") => {
      const inventory: string[] = [];
      const writer = await start(env, owned, bin, inventory);
      expect(inventory).toEqual([expected]);
      return { ...writer, inventory, expected };
    };
    const stop = async ({
      server,
      drained,
      inventory,
      expected,
    }: Awaited<ReturnType<typeof open>>) => {
      server.kill("SIGTERM");
      expect([0, 130]).toContain(await server.exited);
      await drained;
      expect(inventory).toEqual([expected]);
    };
    // Missing enrollment fails before the service has an inventory to check.
    const manual = await open("WARN Codex enrollment unavailable. Native admission disabled.");
    await manual.ok("bus_join", { ...sender, runtime: "other", cwd: home });
    await stop(manual);
    await mkdir(root, { mode: 0o700 });
    await mkdir(join(home, ".local/bin"), { recursive: true });
    await writeFile(trace, "");
    // The fixed helper must inherit both the Bus lock and the selected home's CIM lock.
    const locks = { [a.home]: main.lifetime.path, [b.home]: studio.lifetime.path };
    await writeFile(
      bin,
      `#!${process.execPath}
import { appendFileSync, fstatSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
const file=${JSON.stringify(trace)};
appendFileSync(file,"launch "+process.env.CODEX_HOME+"\\n");
if(process.argv[2]!=="app-server") {appendFileSync(file,"unexpected launch\\n"); process.exit(1)}
const lifetime=${JSON.stringify(locks)}[process.env.CODEX_HOME];
for(const [fd,path] of [[3,${JSON.stringify(join(root, "helper.lock"))}],[4,lifetime]]) {
  const actual=fstatSync(fd,{bigint:true});
  const expected=statSync(path,{bigint:true});
  if(actual.dev!==expected.dev || actual.ino!==expected.ino) process.exit(fd);
}
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line);
  if(id===undefined) continue;
  let result;
  if(method==="initialize") result={codexHome:process.env.CODEX_HOME};
  else {
    // A lost queue row needs completion evidence. A rollout lookup without
    // turns would instead mean the writer had entered its borrow path.
    const op=method==="thread/read" && params.includeTurns===true ? "history" : method;
    appendFileSync(file,[op,process.env.CODEX_HOME,params.threadId].join(" ")+"\\n");
    if(method==="thread/queue/list") result={data:[]};
    else if(method==="thread/queue/add") result={queuedSubmission:{id:"queue",...params}};
    else if(op==="history") result={thread:{id:params.threadId,turns:[]}};
    else process.exit(2);
  }
  console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}
`,
      { mode: 0o700 }
    );
    await writeFile(
      manager,
      `#!/bin/sh
echo "$1 $2 $3 $CODEX_HOME" >> "$HOME/requests"
echo '{"v":1,"holder":"desktop"}'
if [ "$2" = studio ] && [ ! -f "$HOME/allow" ]; then echo extra; fi
`,
      { mode: 0o700 }
    );
    const grant = (name: string, fields: object) =>
      writeFile(join(root, name), JSON.stringify({ version: 1, ...fields }), { mode: 0o600 });
    await grant("enrollment.json", {
      installation,
      homes: [a, b],
      helperSha256: createHash("sha256")
        .update(await readFile(bin))
        .digest("hex"),
    });
    // Require a positive in a quiet writer before either original joins.
    await grant("routes.json", { assignments: [], held: [left, right] });
    const held = await open();
    const enroll = async (instanceId: string, peer: typeof left) => {
      await held.ok("bus_join", {
        ...peer,
        runtime: "codex",
        codexThreadId: peer.session,
        cwd: home,
      });
      const { binding } = await held.ok("bus_observe_wake", peer);
      const { run } = Schema.decodeUnknownSync(Schema.Struct({ run: Schema.NonEmptyString }))(
        binding
      );
      return { instanceId, generationId: "one", joinId: run, binding };
    };
    const leftGrant = await enroll(a.instanceId, left);
    const rightGrant = await enroll(b.instanceId, right);
    await stop(held);
    expect(held.helperSelected()).toBe(false);
    expect(await log()).toBe("");

    // Move a working boolean enrollment to the protected mode without changing its seed.
    const config = join(bus, "config.json");
    const settings = JSON.parse(await readFile(config, "utf8"));
    await writeFile(
      config,
      JSON.stringify({
        ...settings,
        codexDesktops: { helperAdmission: [studio, main] },
      })
    );

    // One wrong generation rejects the complete view while manual mail still works.
    await grant("routes.json", {
      assignments: [leftGrant, { ...rightGrant, generationId: "wrong" }],
      held: [],
    });
    const refused = await open("WARN Codex Desktop inventory unavailable at first reconcile");
    expect(await refused.ok("bus_read", { ...left, peek: true })).toMatchObject({ messages: [] });
    await stop(refused);
    expect(await log()).toBe("");

    await grant("routes.json", { assignments: [leftGrant, rightGrant], held: [] });
    const first = await open();
    // An intent can appear after startup, while the inventory remains valid.
    await writeFile(studio.intent, "", { flag: "wx", mode: 0o600 });
    const operation = Bun.randomUUIDv7();
    await first.ok("bus_publish", {
      from: sender.address,
      session: sender.session,
      operation,
      to: [left.address, right.address],
      body: "two homes",
    });
    const wait = async (row: string | undefined, deferred?: string) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const lines = (await log()).split("\n");
        if (
          (row === undefined || lines.includes(row)) &&
          (deferred === undefined || first.helperDeferrals.has(deferred))
        )
          return;
        await Bun.sleep(25);
      }
      if (deferred && !first.helperDeferrals.has(deferred))
        throw new Error("No pre-launch helper deferral for " + deferred);
      throw new Error("Missing Desktop request in " + (await log()));
    };
    const addLeft = "thread/queue/add " + a.home + " " + left.session;
    const addRight = "thread/queue/add " + b.home + " " + right.session;
    const checkRight = "desktop-holder studio " + right.session + " " + b.home;
    // Wait for both visits before consuming the blocked home's mail. The helper
    // records its first action even if it never receives a protocol request.
    await wait(addLeft, right.address);
    expect(await first.ok("bus_read", right)).toMatchObject({
      messages: [{ id: operation }],
    });
    await rm(studio.intent);
    // An unreserved thread uses the ordinary factory for the enrolled default.
    // Its intent must stop even a queue listing before the helper's first action.
    await writeFile(main.intent, "", { flag: "wx", mode: 0o600 });
    const ordinary = { address: "fixture/ordinary", session: randomUUID() };
    await first.ok("bus_join", {
      ...ordinary,
      runtime: "codex",
      codexThreadId: ordinary.session,
      cwd: home,
    });
    const ordinaryMail = Bun.randomUUIDv7();
    await first.ok("bus_publish", {
      from: sender.address,
      session: sender.session,
      operation: ordinaryMail,
      to: [ordinary.address],
      body: "ordinary default",
    });
    await wait(undefined, ordinary.address);
    expect((await log()).split("\n").filter((line) => line.startsWith("launch "))).toEqual([
      "launch " + a.home,
    ]);
    expect(await first.ok("bus_read", ordinary)).toMatchObject({
      messages: [{ id: ordinaryMail }],
    });
    await stop(first);
    expect(first.helperSelected()).toBe(true);
    const blocked = (await log()).split("\n");
    expect(blocked.filter((line) => line.startsWith("launch "))).toEqual(["launch " + a.home]);
    expect(blocked).not.toContain(checkRight);

    await rm(main.intent);
    const retry = await open();
    const next = Bun.randomUUIDv7();
    await retry.ok("bus_publish", {
      from: sender.address,
      session: sender.session,
      operation: next,
      to: [right.address],
      body: "after switch",
    });
    await wait(checkRight);
    expect(await retry.ok("bus_read", { ...right, peek: true })).toMatchObject({
      messages: [{ id: next }],
    });
    await stop(retry);
    expect(await log()).toContain("launch " + b.home);
    expect(await log()).not.toContain(addRight);
    // An empty listing on restart is deliberate. The first home already spent
    // its message, while the refused probe in the second spent nothing.
    await writeFile(join(home, "allow"), "");
    const second = await open();
    await wait(addRight);
    for (const peer of [left, right]) {
      const request = { ...peer, readId: Bun.randomUUIDv7() };
      for (const replayed of [false, true]) {
        expect(await second.ok("bus_read", request)).toMatchObject({
          messages: [{ id: peer === left ? operation : next }],
          receipt: { replayed },
        });
      }
    }
    await stop(second);
    const lines = (await log())
      .trim()
      .split("\n")
      .filter((l) => !/^(thread\/queue\/list|history|launch) /.test(l));
    expect(lines.filter((l) => !l.startsWith("desktop-holder "))).toEqual([addLeft, addRight]);
    expect(lines).toContain("desktop-holder main " + left.session + " " + a.home);
    expect(lines.filter((l) => l === checkRight)).toHaveLength(2);
    expect(lines.at(-1)).toBe(addRight);
  } finally {
    try {
      await owned.stop();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}, 45_000);

async function checkResidentSwitch(
  outcome: "pending" | "completed" | "ordinary" | "interrupted" | "lost"
) {
  const home = await realpath(await mkdtemp("/tmp/bus-switch-"));
  const owned = ownership();
  try {
    const { bus, env, installation } = await nativeInstallation(home, { codexSwitch: true });
    const root = join(bus, "codex-switch");
    const unix = join(root, "control.sock");
    const recovery = outcome === "interrupted" || outcome === "lost";
    const main = {
      instanceId: "main",
      oldGenerationId: "g1",
      attemptId: recovery ? "a".repeat(32) : "first",
    };
    const studio = { instanceId: "studio", oldGenerationId: "s1", attemptId: "other" };
    const homes = [
      { instanceId: "main", home: join(home, ".codex"), oldGenerationId: "g1", aliases: ["alias"] },
      { instanceId: "studio", home: join(home, "studio"), oldGenerationId: "s1", aliases: [] },
    ];
    for (const dir of [root, ...homes.map((h) => h.home)]) await mkdir(dir, { mode: 0o700 });
    const provision = (file: string, values: object) =>
      writeFile(join(root, file), JSON.stringify({ version: 1, installation, ...values }), {
        mode: 0o600,
        flag: "wx",
      });
    const post = (request: object) => ({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(4000),
    });
    const send = (request: object) => fetch("http://localhost/switch", { ...post(request), unix });
    const control = async (request: object) => {
      const response = await send(request);
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, unknown>;
    };
    const hold = async (key: typeof main) => {
      const held = await control({ ...key, action: "hold" });
      expect(held).toMatchObject({ ...key, phase: "held", receipt: expect.any(String) });
      return held.receipt;
    };
    const verify = async (
      key: typeof main,
      receipt: unknown,
      replacementGenerationId: string,
      completed?: object[]
    ) => {
      const home = homes.find((h) => h.instanceId === key.instanceId)?.home;
      const proof = { ...key, receipt, replacementGenerationId };
      await provision(`verified.${key.instanceId}.${key.oldGenerationId}.json`, {
        ...proof,
        home,
        completed,
      });
      return { ...proof, action: "release" };
    };

    // The peer records each acceptance before replying. A subsequent helper sees
    // an empty queue and can obtain positive terminal evidence through thread/read.
    const bin = join(home, "codex");
    const launches = join(home, "launches");
    const adds = join(home, "adds");
    const relisted = join(home, "relisted");
    const accepted = join(home, "accepted");
    const answer = join(home, "answer");
    const observed = join(home, "observed");
    const methods = join(home, "methods");
    const lifeline = join(home, "lifeline.sock");
    const mode = join(home, "mode");
    const ready = join(home, "ready");
    const completed = join(home, "completed");
    const waitForFile = async (path: string) => {
      const deadline = Date.now() + 8000;
      while (!existsSync(path) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(path)).toBe(true);
    };
    await writeFile(
      bin,
      `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
function publish(path, text) {
  writeFileSync(path + ".tmp", text, { flag: "wx" });
  renameSync(path + ".tmp", path);
}
const firstPost = ${JSON.stringify(accepted)};
const stage = ${recovery} ? readFileSync(${JSON.stringify(mode)}, "utf8") : "ordinary";
if (stage === "interrupted" || stage === "lost") {
  const { exitWithParent } = await import(${JSON.stringify(join(import.meta.dir, "processes.ts"))});
  exitWithParent();
  publish(${JSON.stringify(ready)}, String(process.pid));
  while (!existsSync(${JSON.stringify(answer)})) await Bun.sleep(5);
}
appendFileSync(${JSON.stringify(launches)}, process.argv[2] + "\\n");
if (process.argv[2] !== "app-server") process.exit(1);
// The recovery caller waits for a clean exit after closing stdin.
const { createInterface } = await import("node:readline");
for await (const line of createInterface({input:process.stdin})) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (stage !== "ordinary") appendFileSync(${JSON.stringify(methods)}, method + "\\n");
  let result;
  if (method === "initialize") result = { codexHome: process.env.CODEX_HOME };
  else if (method === "thread/queue/list") {
    if (stage === "interrupted") {
      publish(${JSON.stringify(observed)}, params.threadId);
      continue;
    }
    if (stage === "survive" || stage === "lookup") {
      const item = JSON.parse(readFileSync(firstPost, "utf8"));
      if (params.threadId !== item.threadId) process.exit(4);
      if (params.cursor == null) result = { data: [], nextCursor: "page2" };
      else if (params.cursor !== "page2") process.exit(5);
      else if (stage === "survive") {
        // This input belongs to the test supervisor. EOF on writer stdin must not
        // release the inherited file description before the supervisor observes it.
        const { createConnection } = await import("node:net");
        const { fstatSync } = await import("node:fs");
        const link = createConnection(${JSON.stringify(lifeline)});
        link.on("error", () => process.exit(6));
        setTimeout(() => process.exit(7), 12000).unref();
        for await (const nonce of createInterface({input:link})) {
          const {dev,ino} = fstatSync(3);
          link.write(JSON.stringify({nonce,pid:process.pid,dev,ino}) + "\\n");
        }
        process.exit(0);
      } else result = { data: [item] };
    } else {
      if (existsSync(firstPost)) publish(${JSON.stringify(relisted)}, params.threadId);
      result = { data: [] };
    }
  }
  else if (method === "thread/read") {
    const turns = [];
    if (params.includeTurns === true && ${outcome === "ordinary"}) {
      const done = existsSync(${JSON.stringify(completed)});
      if (!done) publish(${JSON.stringify(observed)}, params.threadId);
      const post = JSON.parse(readFileSync(firstPost, "utf8"));
      if (post.threadId !== params.threadId) process.exit(3);
      turns.push({
        id: "turn-1", status: done ? "completed" : "inProgress", completedAt: done ? 1234 : null, itemsView: "full",
        items: [{ type: "userMessage", id: "item-1", clientId: post.clientUserMessageId,
          content: [{ type: "text", text: post.input[0].text, text_elements: [] }] }],
      });
    }
    const thread = { id: params.threadId, turns };
    if (${outcome === "ordinary"} && params.includeTurns !== true) {
      thread.historyMode = "legacy";
      thread.path = ${JSON.stringify(join(home, ".codex", "rollout.jsonl"))};
      writeFileSync(thread.path, [
        { type: "session_meta", payload: { id: params.threadId } },
        { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: params.threadId,
          thread_settings: { approval_policy: "never", collaboration_mode: { mode: "default" },
            active_permission_profile: { id: ":read-only" } } } },
        { type: "event_msg", payload: { type: "task_complete" } },
      ].map((row) => JSON.stringify(row)).join("\\n") + "\\n");
    }
    result = { thread };
  }
  else if (method === "thread/queue/add") {
    appendFileSync(${JSON.stringify(adds)}, params.clientUserMessageId + "\\n");
    const second = existsSync(firstPost);
    const queuedSubmission = { id: second ? "q2" : "q1", ...params };
    publish(second ? firstPost + ".2" : firstPost, JSON.stringify(queuedSubmission));
    if (stage === "lost") {
      publish(${JSON.stringify(observed)}, params.threadId);
      continue;
    }
    const deadline = Date.now() + 5000;
    while (!existsSync(${JSON.stringify(answer)}) && Date.now() < deadline) await Bun.sleep(10);
    result = { queuedSubmission };
  } else process.exit(2);
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`,
      { mode: 0o700 }
    );
    const open = () => start(env, owned, bin);
    const stop = async ({ server }: Awaited<ReturnType<typeof open>>) => {
      server.kill("SIGTERM");
      expect([0, 130]).toContain(await server.exited);
    };
    const checkDisabled = async () => {
      const disabled = await open();
      const manual = { address: "fixture/conflict", session: randomUUID() };
      await disabled.ok("bus_join", {
        ...manual,
        runtime: "codex",
        codexThreadId: manual.session,
        cwd: home,
      });
      const sender = { address: "fixture/other", session: "other" };
      await disabled.ok("bus_join", { ...sender, runtime: "other", cwd: home });
      const operation = Bun.randomUUIDv7();
      await disabled.ok("bus_publish", {
        from: sender.address,
        session: sender.session,
        operation,
        to: [manual.address],
        body: "manual fallback",
      });
      expect(await disabled.ok("bus_read", manual)).toMatchObject({
        messages: [{ id: operation }],
      });
      await stop(disabled);
      expect(existsSync(launches)).toBe(false);
    };
    if (outcome === "pending") {
      await checkDisabled();
      expect(existsSync(unix)).toBe(false);
    }
    const helperSha256 = createHash("sha256")
      .update(await readFile(bin))
      .digest("hex");
    await provision("enrollment.json", { homes, helperSha256 });
    if (outcome === "ordinary") {
      await writeFile(unix, "occupied", { flag: "wx" });
      await checkDisabled();
      expect(await readFile(unix, "utf8")).toBe("occupied");
      await rm(unix);
    }
    if (recovery) {
      await writeFile(mode, outcome);
      const first = await open();
      const { writer } = first;
      const sender = { address: "fixture/sender", session: "sender" };
      const native = { address: "fixture/native", session: randomUUID() };
      await first.ok("bus_join", { ...sender, runtime: "other", cwd: home });
      const { nextReadId } = await first.ok("bus_join", {
        ...native,
        runtime: "codex",
        codexThreadId: native.session,
        cwd: home,
      });
      const postMail = (operation: string) => ({
        from: sender.address,
        session: sender.session,
        to: [native.address],
        operation,
        body: "fixture",
      });
      const before = Bun.randomUUIDv7();
      // Losing the publish reply is possible. Check its commit independently by reading after restart.
      const publishing = first.ok("bus_publish", postMail(before)).catch(() => undefined);
      await waitForFile(ready);
      const pid = Number(await readFile(ready, "utf8"));
      const helper = childrenOf(writer.pid).find((child) => child.pid === pid);
      if (!helper) throw new Error("Synthetic peer is not the writer's child");
      owned.process(helper);
      await writeFile(answer, "");
      await waitForFile(observed);
      const holdRequest = { ...main, action: "hold" };
      const status = { ...main, action: "status" };
      const lost = outcome === "lost";
      const inventory = {
        acceptedPending: 0,
        unknownAdds: lost ? 1 : 0,
        activeExecution: null,
        unknownExecution: 0,
        unprovenRoutes: null,
      };
      const draining = await control(holdRequest);
      expect(draining).toMatchObject({ ...main, inventory, phase: "draining" });
      expect(draining).not.toHaveProperty("receipt");
      const lock = join(root, "helper.lock");
      const { dev, ino } = await lstat(lock);
      expect(lockAvailable(lock, "shared")).toBe(true);
      expect(lockAvailable(lock, "exclusive")).toBe(false);
      expect(alive(helper)).toBe(true);
      killOwned(writer);
      expect(await first.server.exited).toBe(137);
      expect(await exitsWithin(helper)).toBe(true);
      await publishing;
      expect(await readFile(observed, "utf8")).toBe(native.session);
      const trace = () => readFile(methods, "utf8");
      const initial = "initialize\nthread/queue/list\n" + (lost ? "thread/queue/add\n" : "");
      expect(await trace()).toBe(initial);
      const saved = retainedHome(root);
      expect(saved.history).toEqual([
        { oldGenerationId: main.oldGenerationId, attemptId: main.attemptId },
      ]);
      expect(saved.submissions).toHaveLength(lost ? 1 : 0);
      const marker = retainedHome(root, "@scope:main");
      expect(marker).toMatchObject({ active: true, cohortId: expect.any(String) });
      if (lost)
        expect(saved.submissions[0]).toMatchObject({
          queueId: null,
          disposition: "reserved",
          wake: [expect.any(String)],
        });
      expect(lockAvailable(lock, "exclusive")).toBe(true);
      await using authority = await retirementGuard(root, {
        installation,
        home: join(home, ".codex"),
        ...main,
      });
      let current = await open();
      const original = await control(status);
      expect(original).toMatchObject({ ...main, inventory, phase: "unknown" });
      const binding = caseOf(original);
      expect(binding.cohortId).toBe(marker.cohortId);
      expect(await control({ ...status, instanceId: "alias" })).toEqual(original);
      expect(await control(holdRequest)).toEqual(original);
      expect(
        await control({
          ...main,
          action: "release",
          receipt: "absent",
          replacementGenerationId: "g2",
        })
      ).toMatchObject({ phase: "unknown" });
      expect(await control({ ...holdRequest, attemptId: "different" })).toMatchObject({
        phase: "unknown",
      });
      expect(await control(status)).toEqual(original);
      const request = (settlement: RetirementCase & { challenge: string }) => ({
        ...holdRequest,
        instanceId: "alias",
        settlement,
      });
      if (!lost) {
        const settlement = { ...binding, challenge: hexId() };
        const valid = JSON.stringify(request(settlement));
        for (const body of [
          valid.replace('"action":', '"action":"hold","action":'),
          valid.replace('"caseId":', `"caseId":"${binding.caseId}","caseId":`),
          JSON.stringify({ ...status, settlement }),
          JSON.stringify({
            ...main,
            action: "release",
            receipt: "x",
            replacementGenerationId: "g2",
            settlement,
          }),
          JSON.stringify(request({ ...settlement, challenge: "bad" })),
        ]) {
          const invalid = await fetch("http://localhost/switch", { ...post({}), body, unix });
          expect(invalid.status).toBe(400);
          await invalid.body?.cancel();
        }
        expect(authority.steps).toEqual([]);
        for (const variant of ["wrong", "duplicate", "oversize"] as const) {
          const refused = await control(request(authority.issue(binding, variant)));
          expect(refused.phase).toBe("unknown");
          expect(refused).not.toHaveProperty("receipt");
          expect(await control(status)).toEqual(original);
          expect(authority.steps.splice(0)).toEqual(["begin"]);
        }
      }
      expect(authority.steps).toEqual([]);
      expect(await trace()).toBe(initial);
      // The original message and replay survive the crash. Reading that message
      // does not resolve a lost queue response or clear the hold.
      const read = { ...native, readId: nextReadId };
      for (const replayed of [false, true]) {
        expect(await current.ok("bus_read", read)).toMatchObject({
          messages: [{ id: before }],
          receipt: { replayed },
        });
      }
      const after = Bun.randomUUIDv7();
      await current.ok("bus_publish", postMail(after));
      expect(await current.ok("bus_read", native)).toMatchObject({ messages: [{ id: after }] });
      const sibling = await verify(studio, await hold(studio), "s2");
      expect(await control(sibling)).toEqual({
        ...studio,
        phase: "released",
        replacementGenerationId: "s2",
      });
      expect(await control(status)).toEqual(original);
      expect(await readFile(launches, "utf8")).toBe("app-server\n");

      const probe = "initialize\nthread/queue/list\nthread/queue/list\n";
      if (lost) {
        await writeFile(mode, "survive");
        const link = Promise.withResolvers<Socket>();
        await using observer = await fixtureSocket(lifeline, link.resolve);
        const observing = send(request(authority.issue(binding))).catch(() => undefined);
        const socket = await Promise.race([
          link.promise,
          observing.then(() => {
            throw new Error("Recovery helper did not reach page two");
          }),
        ]);
        const [reader] = childrenOf(current.writer.pid);
        if (!reader) throw new Error("Missing recovery helper");
        owned.process(reader);
        const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
        const ping = async () => {
          expect(await lstat(lock)).toMatchObject({ dev, ino });
          const nonce = randomUUID();
          socket.write(nonce + "\n");
          const line = await lines.next();
          if (line.done) throw new Error("Recovery helper disconnected");
          expect(JSON.parse(line.value)).toEqual({ pid: reader.pid, nonce, dev, ino });
          expect(alive(reader)).toBe(true);
        };
        await ping();
        expect(authority.steps.splice(0)).toEqual(["begin"]);
        killOwned(current.writer);
        expect(await current.server.exited).toBe(137);
        await observing;
        await ping();
        const contended = () => {
          for (const candidate of ["shared", "exclusive"] as const)
            expect(lockAvailable(lock, candidate)).toBe(false);
        };
        contended();
        expect(await trace()).toBe(initial + probe);
        const inFlight = retainedHome(root);
        expect(inFlight.submissions).toEqual(saved.submissions);
        expect(inFlight.history).toEqual(saved.history);

        current = await open();
        expect(caseOf(await control(status))).toEqual(binding);
        expect((await control(request(authority.issue(binding)))).phase).toBe("unknown");
        expect(authority.steps).toEqual([]);
        expect(await trace()).toBe(initial + probe);
        expect(await readFile(launches, "utf8")).toBe("app-server\napp-server\n");
        contended();
        await ping();
        socket.end();
        expect(await exitsWithin(reader)).toBe(true);
        expect(await lstat(lock)).toMatchObject({ dev, ino });
        expect(lockAvailable(lock, "exclusive")).toBe(true);
        await writeFile(mode, "lookup");
      }

      // Withhold the decision after all required evidence has arrived.
      const unconfirmed = request(authority.issue(binding, lost ? "withhold" : "disconnect"));
      if (lost) {
        const waiting = send(unconfirmed).catch(() => undefined);
        await Promise.race([
          authority.withheld,
          waiting.then(() => {
            throw new Error("Recovery lookup ended before authorization");
          }),
        ]);
        expect(lockAvailable(lock, "shared")).toBe(false);
        killOwned(current.writer);
        expect(await current.server.exited).toBe(137);
        await waiting;
      } else {
        expect((await control(unconfirmed)).phase).toBe("unknown");
        expect(await control(status)).toEqual(original);
        await stop(current);
      }
      expect(authority.steps.splice(0)).toEqual(["begin", "ready"]);
      expect(await trace()).toBe(initial + (lost ? probe.repeat(2) : ""));
      expect(retainedHome(root)).toEqual(saved);
      expect(retainedHome(root, "@scope:main")).toEqual(marker);
      current = await open();
      expect(caseOf(await control(status))).toEqual(binding);
      expect((await control(unconfirmed)).phase).toBe("unknown");
      expect(authority.steps.splice(0)).toEqual(["denied"]);
      expect(caseOf(await control(status))).toEqual(binding);

      // Never read the HTTP response. Cut the client and writer at the guard's
      // independent done observation, then recover exclusively through status.
      const caller = new AbortController();
      const reply = fetch("http://localhost/switch", {
        ...post(request(authority.issue(binding))),
        unix,
        signal: caller.signal,
      }).catch(() => undefined);
      try {
        await Promise.race([
          authority.done,
          once(AbortSignal.timeout(5000), "abort").then(() => {
            throw new Error("Missing guard completion");
          }),
        ]);
      } finally {
        caller.abort();
      }
      killOwned(current.writer);
      expect(await current.server.exited).toBe(137);
      await reply;
      expect(authority.steps.splice(0)).toEqual(["begin", "ready", "commit", "done"]);
      expect(await trace()).toBe(initial + (lost ? probe.repeat(3) : ""));
      const final = await open();
      const held = await control(status);
      expect(held).toMatchObject({ ...main, phase: "held", receipt: expect.any(String) });
      expect(await control(holdRequest)).toEqual(held);
      expect(authority.steps).toEqual([]);
      if (lost) {
        const posted = JSON.parse(await readFile(accepted, "utf8"));
        expect(held.pending).toEqual([
          {
            threadId: native.session,
            queueId: "q1",
            clientUserMessageId: posted.clientUserMessageId,
            input: createHash("sha256").update(posted.input[0].text).digest("hex"),
          },
        ]);
        expect(await readFile(adds, "utf8")).toBe(posted.clientUserMessageId + "\n");
        expect(await trace()).toBe(initial + probe.repeat(3));
        await stop(final);
        const recovered = retainedHome(root).submissions;
        expect(recovered).toEqual([
          { ...saved.submissions[0], queueId: "q1", disposition: "pending" },
        ]);
      } else {
        expect(held.pending).toEqual([]);
        expect(
          (
            await control({
              ...main,
              action: "release",
              receipt: held.receipt,
              replacementGenerationId: "g2",
            })
          ).phase
        ).toBe("unknown");
        await writeFile(mode, "ordinary");
        expect(await control(await verify(main, held.receipt, "g2"))).toEqual({
          ...main,
          phase: "released",
          replacementGenerationId: "g2",
        });
        await stop(final);
        const reopened = await open();
        const fresh = Bun.randomUUIDv7();
        await reopened.ok("bus_publish", postMail(fresh));
        await waitForFile(accepted);
        const posted = JSON.parse(await readFile(accepted, "utf8"));
        expect(posted.threadId).toBe(native.session);
        expect(await reopened.ok("bus_read", native)).toMatchObject({ messages: [{ id: fresh }] });
        await stop(reopened);
        expect(await readFile(adds, "utf8")).toBe(posted.clientUserMessageId + "\n");
      }
      return;
    }
    const first = await open();
    const socket = await lstat(unix);
    expect(socket.isSocket()).toBe(true);
    expect(socket.mode & 0o777).toBe(0o600);
    const tcp = await fetch(
      `http://127.0.0.1:${first.port}/switch`,
      post({ ...main, action: "hold" })
    );
    expect(tcp.status).toBe(404);
    await tcp.body?.cancel();
    for (const extra of [{ instanceId: "all" }, { home: homes[1]?.home }]) {
      const invalid = await send({ ...main, action: "hold", ...extra });
      expect(invalid.status).toBe(400);
      await invalid.body?.cancel();
    }
    expect((await first.listTools()).tools.some((tool) => /switch/i.test(tool.name))).toBe(false);
    const otherRoute = await fetch("http://localhost/wake-scan", { ...post(main), unix });
    expect(otherRoute.status).toBe(404);
    await otherRoute.body?.cancel();
    expect(await control({ ...main, action: "status" })).toMatchObject({
      ...main,
      phase: "unknown",
    });
    const sender = { address: "fixture/sender", session: "sender" };
    const manual = { address: "fixture/manual", session: "manual" };
    const native = { address: "fixture/native", session: randomUUID() };
    const interactive = { runtime: "other", cwd: home };
    await first.ok("bus_join", { ...sender, ...interactive });
    const { nextReadId } = await first.ok("bus_join", { ...manual, ...interactive });
    await first.ok("bus_join", {
      ...native,
      runtime: "codex",
      codexThreadId: native.session,
      cwd: home,
    });
    const sweep = () =>
      first.ok("bus_publish", {
        from: sender.address,
        session: sender.session,
        operation: Bun.randomUUIDv7(),
        to: [manual.address],
        body: "trigger another sweep",
      });
    const postNew = async (writer: typeof first, body: string, path: string) => {
      const operation = Bun.randomUUIDv7();
      await writer.ok("bus_publish", {
        from: sender.address,
        session: sender.session,
        operation,
        to: [native.address],
        body,
      });
      if (body === "B") {
        // The peer has already taken A. Its live turn still owns the thread.
        await waitForFile(observed);
        expect(await writer.ok("bus_read", { ...native, peek: true })).toMatchObject({
          messages: [{ id: operation }],
        });
        expect(existsSync(path)).toBe(false);
        await writeFile(completed, "");
        await sweep();
      }
      await waitForFile(path);
      const posted = JSON.parse(await readFile(path, "utf8"));
      expect(posted).toMatchObject({
        threadId: native.session,
        clientUserMessageId: expect.any(String),
      });
      expect(await writer.ok("bus_read", native)).toMatchObject({ messages: [{ id: operation }] });
      return posted.clientUserMessageId;
    };
    if (outcome === "ordinary") {
      await writeFile(answer, "");
      const a = await postNew(first, "A", accepted);
      // Let the cleanup pass see A missing and in progress before publishing B.
      await sweep();
      await waitForFile(observed);
      await rm(observed);
      const b = await postNew(first, "B", accepted + ".2");
      expect(b).not.toBe(a);
      await stop(first);
      expect(await readFile(adds, "utf8")).toBe([a, b, ""].join("\n"));
      expect(retainedSubmissions(root)).toMatchObject([
        {
          queueId: "q1",
          clientUserMessageId: a,
          disposition: "completed",
          execution: { turnId: "turn-1", itemId: "item-1", completed: true },
        },
        { queueId: "q2", clientUserMessageId: b },
      ]);
      return;
    }
    const receipt = await hold(main);
    const alias = { ...main, instanceId: "alias", action: "status" };
    expect(await control(alias)).toMatchObject({ ...main, phase: "held", receipt });
    const sibling = await verify(studio, await hold(studio), "s2");
    // Discard the release reply. Recover the decision over a new connection after restart.
    const lost = await send(sibling);
    await lost.body?.cancel();

    const operation = Bun.randomUUIDv7();
    const publish = {
      from: sender.address,
      session: sender.session,
      operation,
      to: [manual.address, native.address],
      body: "during hold",
    };
    await first.ok("bus_publish", publish);
    const read = { ...manual, readId: nextReadId };
    expect(await first.ok("bus_read", read)).toMatchObject({ messages: [{ id: operation }] });
    await stop(first);

    const second = await open();
    expect(await second.ok("bus_read", read)).toMatchObject({
      messages: [{ id: operation }],
      receipt: { replayed: true },
    });
    const initial = await second.ok("bus_read", native);
    expect(initial).toMatchObject({
      messages: [{ id: operation }],
      nextReadId: expect.any(String),
    });
    expect(await control(alias)).toMatchObject({ ...main, phase: "held", receipt });
    expect(await control({ ...studio, action: "status" })).toMatchObject({
      ...studio,
      phase: "released",
      replacementGenerationId: "s2",
    });
    expect(
      await control({ ...main, action: "release", receipt, replacementGenerationId: "g2" })
    ).toMatchObject({ phase: "unknown" });
    const release = await verify(main, receipt, "g2");
    expect(await control({ ...release, receipt: sibling.receipt })).toMatchObject({
      phase: "unknown",
    });
    expect(existsSync(launches)).toBe(false);
    expect(await control(release)).toMatchObject({
      ...main,
      phase: "released",
      replacementGenerationId: "g2",
    });

    // The first eligible sweep on the new generation must reach the same installed provider.
    const next = { ...main, oldGenerationId: "g2", attemptId: "second" };
    const nextOperation = Bun.randomUUIDv7();
    const notify = second.ok("bus_publish", {
      ...publish,
      operation: nextOperation,
      body: "after release",
      to: [native.address],
    });
    try {
      const deadline = Date.now() + 8000;
      while (!existsSync(accepted) && Date.now() < deadline) await Bun.sleep(20);
      expect(existsSync(accepted)).toBe(true);
      const draining = await control({ ...next, action: "hold" });
      expect(draining).toMatchObject({ ...next, phase: "draining" });
      expect(draining).not.toHaveProperty("receipt");
    } finally {
      await writeFile(answer, "");
      await notify;
    }
    const posted = JSON.parse(await readFile(accepted, "utf8"));
    expect(posted).toMatchObject({
      id: "q1",
      threadId: native.session,
      clientUserMessageId: expect.any(String),
    });
    const pending = { ...next, phase: "held", inventory: { acceptedPending: 1, unknownAdds: 0 } };
    const retry = { ...next, action: "hold" };
    let held = await control(retry);
    const deadline = Date.now() + 5000;
    while (held.phase === "draining" && Date.now() < deadline) {
      await Bun.sleep(25);
      held = await control(retry);
    }
    expect(held).toMatchObject({ ...pending, receipt: expect.any(String) });
    await stop(second);
    const retained = retainedSubmissions(root);
    const identity = {
      threadId: native.session,
      queueId: posted.id,
      clientUserMessageId: posted.clientUserMessageId,
      input: createHash("sha256").update(posted.input[0].text).digest("hex"),
    };
    expect(retained).toMatchObject([
      { ...identity, wake: [expect.stringMatching(/^[a-f0-9]{64}$/)] },
    ]);

    expect(held.pending).toEqual([identity]);
    const third = await open();
    const status = { ...next, action: "status" };
    expect(await control(status)).toEqual(held);
    if (outcome === "completed") {
      // Only the independent peer's exact item is attested. This simulates CIM's terminal
      // observation while the original mail remains unread.
      await rm(relisted, { force: true });
      const terminal = { turnId: "verified-turn", itemId: "verified-item", completedAt: 1234 };
      const verified = await verify(next, held.receipt, "g3", [{ ...identity, ...terminal }]);
      expect(await control(verified)).toMatchObject({
        ...next,
        phase: "released",
        replacementGenerationId: "g3",
      });
      // Trigger a reconcile without changing the native recipient's eligible set.
      await third.ok("bus_publish", {
        ...publish,
        operation: Bun.randomUUIDv7(),
        to: [manual.address],
      });
      await waitForFile(relisted);
      expect(await readFile(relisted, "utf8")).toBe(native.session);
      // The owner read shares the delivery permit with that sweep. Once it returns,
      // a duplicate add for the unchanged mail would already be in the peer log.
      const request = { ...native, readId: initial.nextReadId };
      for (const replayed of [false, true]) {
        expect(await third.ok("bus_read", request)).toMatchObject({
          messages: [{ id: nextOperation }],
          receipt: { replayed },
        });
      }
      expect(await readFile(adds, "utf8")).toBe(posted.clientUserMessageId + "\n");
      const freshId = await postNew(third, "C", accepted + ".2");
      expect(freshId).not.toBe(posted.clientUserMessageId);
      await stop(third);
      expect(await readFile(adds, "utf8")).toBe(
        [posted.clientUserMessageId, freshId, ""].join("\n")
      );
      const after = Schema.decodeUnknownSync(
        Schema.Array(Schema.Struct({ wake: Schema.Array(Schema.String) }))
      )(retainedSubmissions(root));
      expect(after[1]?.wake).toHaveLength(1);
      expect(after[1]?.wake).not.toEqual(after[0]?.wake);
      expect(retainedSubmissions(root)).toMatchObject([
        {
          ...identity,
          disposition: "completed",
          execution: { turnId: terminal.turnId, itemId: terminal.itemId, completed: true },
        },
        { queueId: "q2", clientUserMessageId: freshId, threadId: native.session },
      ]);
      return;
    }
    expect(await control(await verify(next, held.receipt, "g3"))).toMatchObject({
      phase: "unknown",
    });
    await control(release);
    expect(await control(status)).toMatchObject({ ...pending, receipt: held.receipt });
    // An outstanding add already protects its own thread. A new one tests the home fence.
    const fresh = { address: "fixture/fresh", session: randomUUID() };
    await third.ok("bus_join", {
      ...fresh,
      runtime: "codex",
      codexThreadId: fresh.session,
      cwd: home,
    });
    const freshOperation = Bun.randomUUIDv7();
    await third.ok("bus_publish", { ...publish, operation: freshOperation, to: [fresh.address] });
    expect(await third.ok("bus_read", native)).toMatchObject({ messages: [{ id: nextOperation }] });
    expect(await third.ok("bus_read", fresh)).toMatchObject({ messages: [{ id: freshOperation }] });
    await stop(third);
    expect(await readFile(launches, "utf8")).toBe("app-server\n");
    expect(retainedSubmissions(root)).toEqual(retained);
  } finally {
    try {
      await owned.stop();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}

test(
  "ordinary enrolled wakes progress on the same thread after a read without a switch",
  () => checkResidentSwitch("ordinary"),
  30_000
);

for (const outcome of ["pending", "completed"] as const) {
  test(
    `resident Codex switch preserves ${outcome} work across writer restart`,
    () => checkResidentSwitch(outcome),
    45_000
  );
}

test("the optional writer socket agrees with a direct scan and a path conflict leaves MCP ready", async () => {
  const config = await freshLedger("writer-wake");
  const pin = await createFixtureLedger(config);
  const home = await mkdtemp("/tmp/bus-writer-");
  const owned = ownership();
  let traces: ReturnType<typeof nativeCollector> | undefined;
  try {
    traces = nativeCollector();
    const bus = join(home, "bus");
    const env = { HOME: home, PATH: "/usr/bin:/bin", AGENT_BUS_DIR: bus, AGENT_BUS_PORT: "0" };
    const run = (args: string[]) =>
      Bun.spawnSync([...cli, ...args], { cwd: home, env, timeout: 5000 }).exitCode;
    expect(run(["initialize-installation"])).toBe(0);
    const id = (await readFile(join(bus, "installation-id"), "utf8")).trim();
    const root = join(bus, "wake-evidence");
    const socket = join(root, "scan.sock");
    const peer = randomUUID();
    await mkdir(root, { mode: 0o700 });
    await writeFile(join(root, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
    const { url, ledger: name, token } = config;
    await writeFile(
      join(bus, "config.json"),
      JSON.stringify({
        fluree: { url, ledger: name },
        batchUnfilteredMailboxHistory: true,
        wakeEvidence: { role: "serve", peer },
        writerTracePort: traces.collector.port,
      })
    );
    await writeFile(join(bus, "fluree-token"), token, { mode: 0o600 });
    expect(run(fixtureAttach(id, pin))).toBe(0);
    const { server, ok, port } = await start(env, owned);
    const sender = { address: "fixture/sender", session: "synthetic" };
    const address = "fixture/unread";
    // A complete private envelope must never reach an API route over TCP.
    const publicResponse = await fetch(`http://127.0.0.1:${port}/wake-scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: 0,
        cut: { head: pin.head, incarnation: pin.incarnation },
        address,
        topics: [],
        commit: pin.commit,
        basis: "test",
        nonce: crypto.randomUUID(),
      }),
    });
    expect(publicResponse.status).toBe(404);
    await publicResponse.body?.cancel();
    await ok("bus_join", { ...sender, runtime: "other", cwd: home });
    const operation = Bun.randomUUIDv7();
    await ok("bus_publish", {
      from: sender.address,
      session: sender.session,
      operation,
      to: [address],
      body: "content remains local",
    });
    const siblings = [Bun.randomUUIDv7(), Bun.randomUUIDv7()].sort().map(
      (id) =>
        new Message({
          id,
          ts: "2026-01-01T00:00:00.000Z",
          from: sender.address,
          kind: "message",
          to: [address],
          body: "private sibling",
        })
    );
    const nodes = siblings.map((m) => toNode(m, Schema.encodeSync(MessageJson)(m)));
    await insertRaw(config, { "@graph": [...nodes].reverse() });
    expect((await lstat(socket)).isSocket()).toBe(true);
    const wrongSocket = await fetch("http://localhost/switch", {
      unix: socket,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        instanceId: "main",
        oldGenerationId: "g1",
        attemptId: "a",
        action: "hold",
      }),
    });
    expect(wrongSocket.status).toBe(503);
    await wrongSocket.body?.cancel();
    const binding: ServeBinding = {
      version: 1,
      installation: peer,
      url,
      ledger: name,
      incarnation: pin.incarnation,
      era: 1,
      anchor: { head: pin.head, commit: pin.commit },
    };
    const existing = openFluree(config, { existingOnly: true, unfilteredHistory: true }).pipe(
      Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer))
    );
    const store = requireResource({ resource: storeResource, reason: "Compare wake evidence" });
    const checked = Promise.withResolvers<Exit.Exit<void, unknown>>();
    const local = defineServerLocalPlugin({
      capability: "wake-evidence-test",
      services: {},
      resourceRequirements: [store],
      subscribe: () => Effect.acquireRelease(Queue.sliding<void>(1), Queue.shutdown),
      run: ({ resources }) =>
        Effect.gen(function* () {
          const bound = resources.get(store);
          expect(bound).not.toHaveProperty("context");
          expect(bound.listen).toBeUndefined();
          const ledger = makeLedger(bound.opening);
          const { cut } = yield* ledger.presenceAt();
          const commit = yield* ledger.sourceCommitAt(cut);
          const input = { cut, from: pin.head, address, topics: [] };
          const direct = yield* scanWake(ledger, input);
          expect(direct.routes.map((r) => r.message.id)).toEqual([
            operation,
            ...siblings.map((m) => m.id),
          ]);
          expect(direct.routes.slice(1)).toEqual(
            siblings.map(({ id, ts, to }) => ({ end: cut.head, message: { id, ts, to } }))
          );
          if (!ledger.remoteWakeScan) throw new Error("The requester has no wake evidence client.");
          expect(yield* ledger.remoteWakeScan(input, commit, "fixture")).toEqual(direct);
          // Even the paired signer cannot add caller identity to the wire shape.
          const injected = { ...input, actor: "peer" };
          expect(
            (yield* Effect.flip(ledger.remoteWakeScan(injected, commit, "fixture")))._tag
          ).toBe("LedgerError");
          // Retracting one route invalidates the group and withholds even the earlier valid mail.
          const node = nodes[0]!;
          yield* Effect.promise(async () => {
            const r = await flureeFetch("/v1/fluree/update?ledger=" + encodeURIComponent(name), {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                "@context": node["@context"],
                delete: [{ "@id": node["@id"], "bus:to": address }],
              }),
            });
            await r.arrayBuffer();
            expect(r.ok).toBe(true);
          });
          const { cut: later } = yield* ledger.presenceAt();
          expect(later.head).toBe(cut.head + 1);
          const damaged = { ...input, cut: later };
          const laterCommit = yield* ledger.sourceCommitAt(later);
          expect((yield* Effect.flip(scanWake(ledger, damaged))).message).toContain(
            "at t=" + cut.head
          );
          expect(
            (yield* Effect.flip(ledger.remoteWakeScan(damaged, laterCommit, "fixture"))).message
          ).toBe("The private wake scan could not be verified.");
          expect(yield* ledger.remoteWakeScan(input, commit, "fixture")).toEqual(direct);
          expect(yield* ledger.end).toBe(later.head);
        }).pipe(
          Effect.timeout("10 seconds"),
          Effect.exit,
          Effect.tap((exit) => Effect.sync(() => checked.resolve(exit)))
        ),
    });
    const app = defineApp({ id: "agent-bus", plugins: [local] });
    const { requester } = defineProcessCatalog({
      requester: { id: "requester", roles: ["server"], pluginIdentities: [{ pluginId: local.id }] },
    });
    const started = await startApp(
      defineEntrypoint({
        id: "requester",
        app,
        process: requester,
        profile: defineRuntimeProfile({
          id: "local",
          harnesses: ["local"],
          configSources: [{ kind: "memory" }],
          providers: [
            providerSelection({
              provider: flureeProvider([
                binding,
                existing,
                verifyServeHistory(binding),
                { role: "request", root, peer: id },
              ]),
            }),
          ],
        }),
        identity: {
          app: app.id,
          process: requester.id,
          entrypoint: "requester",
          deployment: "test",
          source: "fixture",
        },
      }),
      {
        sources: { appRoot: import.meta.dir, memory: {} },
        integrations: [{ surface: "server/local", harness: createLocalHarness({ id: "local" }) }],
        finalization: { policy: "waitForNativeStop", deadlineMs: 5000 },
      }
    );
    try {
      const outcome = await Effect.runPromise(
        Effect.promise(() => checked.promise).pipe(Effect.timeout("12 seconds"))
      );
      if (Exit.isFailure(outcome)) throw Cause.squash(outcome.cause);
    } finally {
      await started.stop();
    }
    server.kill("SIGTERM");
    expect([0, 130]).toContain(await server.exited);
    expect(existsSync(socket)).toBe(false);

    // Only authenticated, valid envelopes reach the paired service, including the damaged scan.
    const spans = orderedSpans(traces.batches);
    const scans = spans.filter(
      (span) =>
        span.name === "service.operation" &&
        span.attributes.some((a) => a.key === "rpc.method" && a.value.stringValue === "wake.scan")
    );
    expect(scans.map((s) => s.status.code)).toEqual([0, 2, 0]);
    for (const { traceId } of scans)
      expect(
        spans.some((s) => s.traceId === traceId && s.name === "Ledger.mailboxEvidenceAt")
      ).toBe(true);
    for (const marker of [peer, address, operation, "private sibling"])
      expect(traces.wire.some((body) => body.includes(marker))).toBe(false);

    const unrelated = "unrelated file";
    await writeFile(socket, unrelated, { flag: "wx", mode: 0o600 });
    const reopened = await start(env, owned);
    expect((await reopened.ok("bus_queries", {})).ledger).toBe(pin.incarnation);
    expect((await lstat(socket)).isFile()).toBe(true);
    expect(await readFile(socket, "utf8")).toBe(unrelated);
    reopened.server.kill("SIGTERM");
    expect([0, 130]).toContain(await reopened.server.exited);
    expect(await readFile(socket, "utf8")).toBe(unrelated);
  } finally {
    try {
      await owned.stop();
    } finally {
      await Promise.all([traces?.collector.stop(true), rm(home, { recursive: true, force: true })]);
    }
  }
}, 30000);
