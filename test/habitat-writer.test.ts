import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Message, MessageJson } from "@agent-bus/protocol/messages";
import { BUILD } from "@agent-bus/protocol/version";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { defineApp, defineEntrypoint, defineProcessCatalog, startApp } from "@habitat-ai/sdk/app";
import { defineServerLocalPlugin } from "@habitat-ai/sdk/plugins/server/local";
import { createLocalHarness } from "@habitat-ai/sdk/runtime/harnesses/local";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { Cause, Effect, Exit, FileSystem, Layer, Queue, Schema, Scope } from "effect";
import { FetchHttpClient } from "effect/http";
import { writerTelemetry } from "../apps/agent-bus/runtime/telemetry.ts";
import { serveInputs } from "../apps/agent-bus/src/installation.ts";
import { switchSocket } from "../apps/agent-bus/src/switch-socket.ts";
import type { ServeBinding } from "../resources/installation/contract.ts";
import { openFluree } from "../resources/store/providers/fluree/adapter.ts";
import { flureeProvider } from "../resources/store/providers/fluree/index.ts";
import { storeResource } from "../resources/store/runtime.ts";
import { modernHttp } from "../scripts/private-modern-http.ts";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import { makeLedger } from "../services/bus/src/service/middleware/stores.ts";
import { scanWake } from "../services/bus/src/service/model/policy/wake-scan.ts";
import { flureeFetch, freshLedger, insertRaw } from "./fluree-server.ts";
import { verifyServeHistory } from "./installation-fixture.ts";
import { childrenOf, ownership } from "./processes.ts";
import { createFixtureLedger, fixtureAttach } from "./serve-binding-fixture.ts";
import { KILL_AFTER_MS, spawnSupervised } from "./supervised.ts";

const cli = [
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "../apps/agent-bus/src/bin.ts"),
];

async function start(
  env: Record<string, string> & { HOME: string },
  owned: ReturnType<typeof ownership>,
  codex = "/usr/bin/false"
) {
  const server = owned.supervisor(
    spawnSupervised([...cli, "serve", "--codex", codex], {
      cwd: env.HOME,
      env,
      stdout: "ignore",
      stderr: "ignore",
    })
  );
  // Let serve bind port zero, and contact only its own loopback listener.
  let writer;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && server.exitCode === null) {
    await Bun.sleep(50);
    if (!writer) {
      [writer] = childrenOf(server.pid);
      if (!writer) continue;
      owned.process(writer);
    }
    const listener = Bun.spawnSync(
      ["lsof", "-nP", "-a", "-p", String(writer.pid), "-iTCP", "-sTCP:LISTEN", "-Fn"],
      { timeout: 2000 }
    );
    const port = /^n127\.0\.0\.1:(\d+)$/m.exec(listener.stdout.toString())?.[1];
    if (!listener.success || !port) continue;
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
    return { server, call, ok, port, listTools: client.listTools };
  }
  throw new Error("The supervised writer did not start listening.");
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

function checkHistoryTraces(batches: string[]) {
  // A search can cross export batches. Associate the provider spans with their own request.
  const spans = batches.flatMap((batch) =>
    packet(batch).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((scope) => scope.spans))
  );
  spans.sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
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
    expect([...publications].some((id) => admissions.has(id))).toBe(true);
  expect(instances.size).toBe(1);
  return [...instances][0];
}

test("serve ends a subscribed wait with an empty batch and preserves unrelated mail on restart", async () => {
  const ledger = await freshLedger("writer-stop");
  const pin = await createFixtureLedger(ledger);
  const home = await mkdtemp(join(tmpdir(), "agent-bus-writer-"));
  const owned = ownership();
  const batches: string[] = [];
  const headers: string[] = [];
  let stall = false;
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
    const run = (args: string[]) =>
      Bun.spawnSync([...cli, ...args], { cwd: home, env, timeout: 5000 }).exitCode;
    expect(run(["initialize-installation"])).toBe(0);
    const id = await readFile(join(bus, "installation-id"), "utf8");
    const { url, ledger: name, token } = ledger;
    await writeFile(
      join(bus, "config.json"),
      JSON.stringify({
        writerTracePort: collector.port,
        writerTraceHost: "mini",
        batchUnfilteredMailboxHistory: true,
        fluree: { url, ledger: name },
      })
    );
    await writeFile(join(bus, "fluree-token"), token, { mode: 0o600 });
    expect(run(fixtureAttach(id, pin))).toBe(0);

    const { server, call, ok } = await start(env, owned);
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
    await observe(first);
    expect(settled).toBe(false);

    const stopping = performance.now();
    server.kill("SIGTERM");
    const [result, code] = await Promise.all([waiting, server.exited]);
    expect(performance.now() - stopping).toBeLessThan(KILL_AFTER_MS);
    expect([0, 130]).toContain(code); // BunRuntime maps interruption-only exits to 130.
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
      messages: [{ id: operation, body: "private-pending-message" }],
    });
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
      "private-pending-message",
      "last call ",
      "authorization",
    ])
      expect(wire.includes(marker)).toBe(false);
  } finally {
    release.resolve();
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

// Read only after the writer has stopped. A receipt alone cannot tell us which input survived.
function retainedSubmissions(root: string): unknown {
  const db = new Database(join(root, "sender.sqlite"), { readonly: true, strict: true });
  try {
    const row = db.query<{ value: string }, []>("SELECT value FROM records WHERE key='main'").get();
    if (!row) throw new Error("Missing retained home");
    return JSON.parse(row.value).submissions;
  } finally {
    db.close();
  }
}

async function checkResidentSwitch(outcome: "pending" | "completed" | "ordinary") {
  const ledger = await freshLedger("writer-switch");
  const pin = await createFixtureLedger(ledger);
  const home = await realpath(await mkdtemp("/tmp/bus-switch-"));
  const owned = ownership();
  try {
    const bus = join(home, "bus");
    const env = { HOME: home, PATH: "/usr/bin:/bin", AGENT_BUS_DIR: bus, AGENT_BUS_PORT: "0" };
    const run = (args: string[]) =>
      Bun.spawnSync([...cli, ...args], { cwd: home, env, timeout: 5000 }).exitCode;
    expect(run(["initialize-installation"])).toBe(0);
    const installation = (await readFile(join(bus, "installation-id"), "utf8")).trim();
    const { url, ledger: name, token } = ledger;
    await writeFile(
      join(bus, "config.json"),
      JSON.stringify({ fluree: { url, ledger: name }, codexSwitch: true })
    );
    await writeFile(join(bus, "fluree-token"), token, { mode: 0o600 });
    expect(run(fixtureAttach(installation, pin))).toBe(0);

    const root = join(bus, "codex-switch");
    const unix = join(root, "control.sock");
    const main = { instanceId: "main", oldGenerationId: "g1", attemptId: "first" };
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
appendFileSync(${JSON.stringify(launches)}, process.argv[2] + "\\n");
if (process.argv[2] !== "app-server") process.exit(1);
for await (const line of console) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize") result = { codexHome: process.env.CODEX_HOME };
  else if (method === "thread/queue/list") {
    if (existsSync(firstPost)) publish(${JSON.stringify(relisted)}, params.threadId);
    result = { data: [] };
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
    await provision("enrollment.json", { homes });
    if (outcome === "ordinary") {
      await writeFile(unix, "occupied", { flag: "wx" });
      await checkDisabled();
      expect(await readFile(unix, "utf8")).toBe("occupied");
      await rm(unix);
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
  try {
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
      await rm(home, { recursive: true, force: true });
    }
  }
}, 30000);
