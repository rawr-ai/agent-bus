import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { Cause, Effect, Exit, FileSystem, Layer, Queue, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { writerTelemetry } from "../apps/agent-bus/runtime/telemetry.ts";
import { serveInputs } from "../apps/agent-bus/src/installation.ts";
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
  owned: ReturnType<typeof ownership>
) {
  const server = owned.supervisor(
    spawnSupervised([...cli, "serve", "--codex", "/usr/bin/false"], {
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
    return { server, call, ok, port };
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
