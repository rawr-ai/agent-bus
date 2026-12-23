import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("serve ends a subscribed wait with an empty batch and preserves unrelated mail on restart", async () => {
  const ledger = await freshLedger("writer-stop");
  const pin = await createFixtureLedger(ledger);
  const home = await mkdtemp(join(tmpdir(), "agent-bus-writer-"));
  const owned = ownership();
  try {
    const bus = join(home, "bus");
    const env = { HOME: home, PATH: "/usr/bin:/bin", AGENT_BUS_DIR: bus, AGENT_BUS_PORT: "0" };
    const run = (args: string[]) =>
      Bun.spawnSync([...cli, ...args], { cwd: home, env, timeout: 5000 }).exitCode;
    expect(run(["initialize-installation"])).toBe(0);
    const id = await readFile(join(bus, "installation-id"), "utf8");
    const { url, ledger: name, token } = ledger;
    await writeFile(join(bus, "config.json"), JSON.stringify({ fluree: { url, ledger: name } }));
    await writeFile(join(bus, "fluree-token"), token, { mode: 0o600 });
    expect(run(fixtureAttach(id, pin))).toBe(0);

    const { server, call, ok } = await start(env, owned);
    const reader = { address: "fixture/wait", session: "waiting" };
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
      body: "pending",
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
    const reopened = await start(env, owned);
    expect(await reopened.ok("bus_read", neighbor)).toMatchObject({
      messages: [{ id: operation, body: "pending" }],
    });
  } finally {
    try {
      await owned.stop();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}, 45_000);
