import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { modernHttp } from "../scripts/private-modern-http.ts";
import { BUILD } from "../src/version.ts";
import { freshLedger } from "./fluree-server.ts";
import { childrenOf, ownership } from "./processes.ts";
import { createFixtureLedger, fixtureAttach } from "./serve-binding-fixture.ts";
import { KILL_AFTER_MS, spawnSupervised } from "./supervised.ts";

const cli = [process.execPath, "--no-env-file", join(import.meta.dir, "../src/bin.ts")];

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
    return { server, call, ok };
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

function checkTraces(batches: string[], expected: string[]) {
  const instances = new Set<string>();
  const admissions = new Set<string>();
  const publications = new Set<string>();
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
      });
      instances.add(attributes["service.instance.id"]!);
      for (const { spans } of scopeSpans) {
        // The writer traces ledger work without a client span for each HTTP request.
        expect(spans.some((span) => span.kind === 3)).toBe(false);
        for (const span of spans) {
          const method = span.attributes.find(({ key }) => key === "rpc.method")?.value.stringValue;
          if (BigInt(span.endTimeUnixNano) <= BigInt(span.startTimeUnixNano)) continue;
          if (span.name === "Ledger.admit") admissions.add(span.traceId);
          if (span.name === "service.operation" && method) {
            outcomes.add(method + " " + span.status.code);
            if (method === "messaging.publish" && span.status.code === 0)
              publications.add(span.traceId);
          }
        }
      }
    }
  }
  expect([...outcomes]).toEqual(expect.arrayContaining(expected));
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
      JSON.stringify({ writerTracePort: collector.port, fluree: { url, ledger: name } })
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
      body: "private-pending-message",
    });
    await ok("bus_attention", neighbor);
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
    const firstInstance = checkTraces(batches, [
      "mailbox.attention 0",
      "membership.join 0",
      "membership.join 2",
      "messaging.publish 0",
      "queries.history 0",
      "wake.reconcile 0",
    ]);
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
    expect(checkTraces(batches.slice(flushed), ["mailbox.read 0"])).not.toBe(firstInstance);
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
