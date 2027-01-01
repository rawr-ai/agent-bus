/**
 * The release bundle behaves as the source does (docs/frames/release-packaging.md):
 * a bundled `serve` beside a source `serve` on one throwaway authenticated ledger,
 * both run under a clean environment in a decoy directory, and the bundled CLI
 * and hooks used end to end. The bundle runs from a relocated copy with its
 * staging directory gone.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Published } from "@agent-bus/protocol/commands";
import { ReadResult } from "@agent-bus/protocol/mailbox";
import { VERSION } from "@agent-bus/protocol/version";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Layer, Schema } from "effect";
import { McpClient, McpProtocol } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { modernHttp, modernRequest } from "../scripts/private-modern-http.ts";
import {
  bundle,
  bundleStation,
  externalImports,
  fileSha256,
  releaseLauncher,
  removeOwned,
  sourceEntry,
} from "../scripts/release.ts";
import { authoredSkill, verifySkillWire } from "../scripts/skill-wire.ts";
import { flureeServer, ledgerOn } from "./fluree-server.ts";
import { firstLine } from "./processes.ts";
import { copyReleaseSource } from "./release-fixture.ts";
import { sourceIsolated, sourceIsolationRefusesRead } from "./source-isolation.ts";
import { installStationIdentity } from "./station-identity.ts";
import { type Supervised, spawnSupervised } from "./supervised.ts";

const repo = resolve(import.meta.dir, "..");
const ID = "0.0.0-releasebundle";
let root: string;
let cliJs: string;
let stationJs: string;
let decoy: string;
let poisonMark: string;
type Server = { port: number; dir: string; process: Supervised; client: Client };
const servers: Partial<Record<"source" | "bundle", Server>> = {};
/** What each build's initialize-installation printed, both streams together. */
const initialized: Partial<Record<"source" | "bundle", string>> = {};

const freePort = () => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
};

/** The clean environment the managed launcher gives every run: nothing inherited. */
const cleanEnv = (server: Pick<Server, "port" | "dir">) => ({
  HOME: join(root, "home"),
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  AGENT_BUS_DIR: server.dir,
  AGENT_BUS_PORT: String(server.port),
});

const entryOf = (kind: "source" | "bundle") =>
  kind === "source" ? join(repo, "apps/agent-bus/src/bin.ts") : cliJs;

async function run(
  kind: "source" | "bundle",
  args: ReadonlyArray<string>,
  stdin = ""
): Promise<{ code: number; stdout: string; stderr: string }> {
  const server = servers[kind]!;
  const child = Bun.spawn([process.execPath, "--no-env-file", entryOf(kind), ...args], {
    cwd: decoy,
    env: cleanEnv(server),
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

const participant = () => join(root, "participant");

function stationCommand(command: "prepare-station" | "claim-station") {
  return Bun.spawnSync(sourceIsolated([process.execPath, "--no-env-file", cliJs, command], repo), {
    cwd: decoy,
    env: cleanEnv({ dir: participant(), port: 0 }),
    timeout: 8000,
  });
}

// Only the authority gets database credentials. The station is paired to this
// specific writer using the ID printed by the relocated operator command.
function preparePair(dir: string) {
  const prepared = stationCommand("prepare-station");
  expect(prepared.exitCode).toBe(0);
  const station = prepared.stdout.toString().trim();
  expect(station).toMatch(/^[0-9a-f-]{36}$/);
  const keys = join(dir, "station");
  mkdirSync(keys, { mode: 0o700 });
  installStationIdentity(keys);
  writeFileSync(join(keys, station + ".key"), randomBytes(32).toString("hex"), { mode: 0o600 });
  return station;
}

let peer: string;

async function start(kind: "source" | "bundle", ledger: ReturnType<typeof ledgerOn>) {
  const dir = join(root, `bus-${kind}`);
  mkdirSync(dir, { recursive: true });
  const port = freePort();
  const server = { port, dir } as Server;
  // Each installation's delivery identity, initialized by that build's own command, as a
  // first install does; serve refuses to start without it.
  const init = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      entryOf(kind),
      "initialize-installation",
      ...(kind === "bundle" ? ["--fluree-url", ledger.url, "--fluree-ledger", ledger.ledger] : []),
    ],
    { cwd: decoy, env: cleanEnv(server), stdout: "pipe", stderr: "pipe" }
  );
  if (init.exitCode !== 0) throw new Error(`${kind} could not initialize its installation`);
  initialized[kind] = `${init.stdout}${init.stderr}`;
  if (kind === "source") peer = preparePair(dir);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      fluree: { url: ledger.url, ledger: ledger.ledger },
      ...(kind === "source" ? { stationPeer: peer } : {}),
    })
  );
  writeFileSync(join(dir, "fluree-token"), `${ledger.token}\n`, { mode: 0o600 });
  if (kind === "source") {
    // The first installation created the fixture ledger. The second must explicitly
    // attach to that same independently observed genesis, not reuse a creation grant.
    const first = await fetch(
      `${ledger.url}/v1/fluree/show/${encodeURIComponent(ledger.ledger)}?commit=t%3A1`,
      { headers: { authorization: `Bearer ${ledger.token}` } }
    );
    if (!first.ok) throw new Error("Could not observe the fixture ledger's genesis.");
    const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
      await first.json()
    );
    const attached = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        entryOf(kind),
        "bind-existing-ledger",
        "--expected-installation",
        readFileSync(join(dir, "installation-id"), "utf8").trim(),
        "--expected-incarnation",
        id,
        "--expected-head",
        "1",
        "--expected-commit",
        id,
      ],
      { cwd: decoy, env: cleanEnv(server), stdout: "pipe", stderr: "pipe" }
    );
    if (attached.exitCode !== 0)
      throw new Error("Source fixture could not bind to the existing ledger.");
  }
  // A Codex that always fails, so no real Codex delivery is attempted.
  const serve = [
    process.execPath,
    "--no-env-file",
    entryOf(kind),
    "serve",
    "--codex",
    "/usr/bin/false",
  ];
  server.process = spawnSupervised(kind === "bundle" ? sourceIsolated(serve, repo) : serve, {
    cwd: decoy,
    env: cleanEnv(server),
    stdout: "ignore",
    stderr: "ignore",
  });
  servers[kind] = server;
  for (let attempt = 0; ; attempt++) {
    const healthy = await fetch(`http://127.0.0.1:${port}/health`).then(
      (response) => response.ok,
      () => false
    );
    if (healthy) break;
    if (attempt > 150) throw new Error(`${kind} serve did not become healthy`);
    await Bun.sleep(100);
  }
  server.client = new Client({ name: `release-bundle-${kind}`, version: "1" });
  await server.client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
  );
}

function copyApp(destination: string) {
  const app = join(repo, "apps/agent-bus");
  copyReleaseSource(app, destination, join(app, "node_modules"));
  symlinkSync(join(app, "node_modules"), join(destination, "node_modules"), "dir");
}

beforeAll(async () => {
  // Station enrollment checks the Unix socket path length before reading the target.
  root = realpathSync(mkdtempSync("/tmp/agent-bus-release-bundle-"));
  // Build from a disposable source copy, then remove the source and stage before running.
  const sourceCopy = join(root, "source");
  mkdirSync(sourceCopy);
  copyApp(join(sourceCopy, "apps/agent-bus"));
  symlinkSync(join(repo, "plugins"), join(sourceCopy, "plugins"), "dir");
  copyReleaseSource(join(repo, "plugin"), join(sourceCopy, "plugin"));
  copyReleaseSource(join(repo, "package.json"), join(sourceCopy, "package.json"));
  symlinkSync(join(repo, "node_modules"), join(sourceCopy, "node_modules"), "dir");
  const stage = join(root, "stage");
  mkdirSync(stage);
  bundle({
    src: sourceCopy,
    entry: sourceEntry(sourceCopy),
    outfile: join(stage, "cli.js"),
    bun: process.execPath,
    id: ID,
  });
  // The station graph check follows workspace symlinks back to their owning projects.
  bundleStation({ src: repo, outfile: join(stage, "station.js"), bun: process.execPath, id: ID });
  mkdirSync(join(root, "relocated/app"), { recursive: true });
  cliJs = join(root, "relocated/app/cli.js");
  cpSync(join(stage, "cli.js"), cliJs);
  stationJs = join(root, "relocated/app/station.js");
  cpSync(join(stage, "station.js"), stationJs);
  writeFileSync(join(root, "relocated/app/bunfig.toml"), "");
  removeOwned(stage);
  removeOwned(sourceCopy);
  if (process.platform === "darwin" && !sourceIsolationRefusesRead(repo))
    throw new Error("The relocated bundle's source-isolation control failed.");
  // A decoy working directory: a dotenv that would break the run, and a poisoned module
  // that marks the disk if anything resolves it.
  decoy = join(root, "decoy");
  poisonMark = join(root, "poison-loaded");
  mkdirSync(join(decoy, "node_modules/effect"), { recursive: true });
  writeFileSync(join(decoy, ".env"), "AGENT_BUS_PORT=9\nAGENT_BUS_DIR=/nonexistent\n");
  writeFileSync(
    join(decoy, "node_modules/effect/package.json"),
    JSON.stringify({ name: "effect", main: "index.js" })
  );
  writeFileSync(
    join(decoy, "node_modules/effect/index.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(poisonMark)}, "loaded");\n`
  );
  for (const path of ["src", "apps/agent-bus/src"]) {
    mkdirSync(join(decoy, path), { recursive: true });
    cpSync(join(decoy, "node_modules/effect/index.js"), join(decoy, path, "bin.ts"));
  }
  mkdirSync(join(root, "home"));
  const ledger = ledgerOn(await flureeServer(), "release-bundle");
  await start("bundle", ledger);
  await start("source", ledger);
}, 60_000);

afterAll(async () => {
  for (const server of Object.values(servers)) {
    await server?.client?.close().catch(() => undefined);
    server?.process.kill();
    await server?.process.exited;
  }
  removeOwned(root);
});

test("each serve runs on its own installation identity, initialized by its own build", () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/;
  const ids = (["source", "bundle"] as const).map((kind) => {
    const file = join(servers[kind]!.dir, "installation-id");
    const id = readFileSync(file, "utf8");
    expect({ kind, id }).toEqual({ kind, id: expect.stringMatching(uuid) });
    expect({ kind, mode: statSync(file).mode & 0o777 }).toEqual({ kind, mode: 0o600 });
    // Initialization prints nothing, so the identity never reaches a log.
    expect({ kind, printed: initialized[kind] }).toEqual({ kind, printed: "" });
    return id;
  });
  expect(ids[0]).not.toBe(ids[1]);
});

// Supervise even expected refusals in case the command starts a listener.
async function refused(command: string[], env: Record<string, string>) {
  const child = spawnSupervised(command, { cwd: decoy, env, stdout: "pipe", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let outcome: [number, string, string] | "still running";
  try {
    outcome = await Promise.race([
      Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]),
      new Promise<"still running">((settle) => {
        timer = setTimeout(() => settle("still running"), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await child.exited;
    }
  }
  if (outcome === "still running")
    throw new Error(
      `Command neither exited nor closed its output within 10 s (exit ${child.exitCode ?? "none"})`
    );
  const [code, stdout, stderr] = outcome;
  expect({ code, stdout }).toEqual({ code: 1, stdout: "" });
  return stderr;
}

test("each build's serve refuses a store without an identity and creates none", async () => {
  for (const kind of ["source", "bundle"] as const) {
    // A configured store whose identity was never initialized: serve's own loader, bundled
    // or not, must refuse rather than seed one.
    const dir = join(root, `unidentified-${kind}`);
    mkdirSync(dir);
    for (const name of ["config.json", "fluree-token"])
      cpSync(join(servers[kind]!.dir, name), join(dir, name));
    const before = readdirSync(dir).sort();
    const port = freePort();
    const stderr = await refused(
      [process.execPath, "--no-env-file", entryOf(kind), "serve", "--codex", "/usr/bin/false"],
      { ...cleanEnv(servers[kind]!), AGENT_BUS_DIR: dir, AGENT_BUS_PORT: String(port) }
    );
    expect(stderr).toContain("Missing installation-id");
    expect({ kind, files: readdirSync(dir).sort() }).toEqual({ kind, files: before });
  }
}, 30_000);

test("a relocated station refuses another installation's target even with a working writer binding", async () => {
  const server = servers.bundle!;
  const launcher = join(root, "station");
  writeFileSync(launcher, releaseLauncher(join(root, "relocated"), process.execPath, "station"), {
    mode: 0o755,
  });
  const dir = join(server.dir, "station");
  mkdirSync(dir, { mode: 0o700 });
  const { ledger, incarnation, era, anchor } = JSON.parse(
    readFileSync(join(server.dir, ".serve-binding-v1"), "utf8")
  );
  writeFileSync(
    join(dir, "target.json"),
    JSON.stringify({
      station: crypto.randomUUID(),
      authority: crypto.randomUUID(),
      ledger,
      incarnation,
      era,
      anchor,
    }),
    { mode: 0o600 }
  );
  expect(await run("bundle", ["verify-serve-binding"])).toMatchObject({
    code: 0,
    stdout: "serve-binding-v1",
  });
  const snapshot = () =>
    [
      "config.json",
      "fluree-token",
      ".serve-binding-v1",
      "installation-id",
      "station/target.json",
    ].map((name) => fileSha256(join(server.dir, name)));
  const before = snapshot();
  const env = { ...cleanEnv(server), AGENT_BUS_PORT: String(freePort()) };
  for (const command of [
    "initialize-installation",
    "prepare-station",
    "claim-station",
    "bind-existing-ledger",
    "verify-serve-binding",
  ]) {
    const result = Bun.spawnSync(sourceIsolated([launcher, command], repo), {
      cwd: decoy,
      env,
      timeout: 5000,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(`Unknown subcommand "${command}"`);
  }
  for (const command of ["serve", "verify-station-binding"]) {
    const stderr = await refused(sourceIsolated([launcher, command], repo), env);
    expect(stderr).toBe("Station installation does not match this target.\n");
  }
  expect(snapshot()).toEqual(before);
}, 30_000);

test("the bundle reports its release and the source reports itself as source", async () => {
  expect((await run("bundle", ["--version"])).stdout).toBe(`agent-bus v${ID}`);
  expect((await run("source", ["--version"])).stdout).toBe(`agent-bus v${VERSION}+source`);
  expect(servers.bundle!.client.getServerVersion()?.version).toBe(ID);
  expect(servers.source!.client.getServerVersion()?.version).toBe(`${VERSION}+source`);
});

test("hooks, help, parsing failures and helper lookup need neither command host nor writer", () => {
  const copy = join(root, "lazy");
  copyApp(copy);
  // Distinct exit codes make evaluation observable even if the host catches a defect.
  writeFileSync(join(copy, "cli.ts"), "process.exit(73);");
  writeFileSync(join(copy, "src/serve.ts"), "process.exit(74);");
  writeFileSync(join(copy, "src/participant-cli.ts"), "process.exit(75);");
  const probe = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "--no-env-file", join(copy, "src/bin.ts"), ...args], {
      cwd: decoy,
      env: cleanEnv(servers.source!),
      stdin: Buffer.from("{}"),
      timeout: 5000,
    });
  for (const args of [
    ["--help"],
    ["rex", "link", "--help"],
    ["codex-path"],
    ["claude-wake"],
    ["compact-context", "--runtime", "codex"],
  ])
    expect(probe(...args).exitCode).toBe(0);
  const malformed = probe("join");
  expect(malformed.exitCode).toBe(1);
  expect(malformed.stderr.toString() + malformed.stdout.toString()).toContain("--address");
  expect(probe("verify-serve-binding").exitCode).toBe(73);
  expect(probe("peers").exitCode).toBe(75);
  expect(probe("serve").exitCode).toBe(74);
}, 20_000);

test("codex-path follows the selected source or relocated bundle even in a decoy directory", async () => {
  const source = await run("source", ["codex-path"]);
  expect(source.code).toBe(0);
  expect(realpathSync(source.stdout).startsWith(join(repo, "runtime/codex/node_modules/"))).toBe(
    true
  );
  expect(await run("bundle", ["codex-path"])).toMatchObject({
    code: 0,
    stdout: join(root, "relocated/runtime/codex/bin/codex"),
  });
});

test("the relocated bundle verifies its binding and does not offer the retired cursor commands", async () => {
  expect(await run("bundle", ["verify-serve-binding"])).toMatchObject({
    code: 0,
    stdout: "serve-binding-v1",
  });
  const help = await run("bundle", ["--help"]);
  expect(help.code).toBe(0);
  expect(help.stdout).toMatch(/^\s+verify-serve-binding\b/m);
  const rex = await run("bundle", ["rex", "inspect", "--topic", "Review"]);
  expect(rex.code).toBe(1);
  expect(rex.stdout).toBe("");
  expect(rex.stderr).toContain("No Rex enrollment");
  expect(existsSync(join(servers.bundle!.dir, "rex"))).toBe(false);
  expect(help.stdout).not.toMatch(
    /^\s+(cursors|mailbox-source|mailbox-import|mailbox-transition|serve-admission-capability)\b/m
  );
});

test("bundled and source serve present the same MCP surface", async () => {
  const [bundled, source] = [servers.bundle!.client, servers.source!.client];
  expect(bundled.getServerVersion()?.name).toBe(source.getServerVersion()?.name);
  expect(bundled.getInstructions()).toBe(source.getInstructions());
  expect(bundled.getInstructions()?.length ?? 0).toBeGreaterThan(0);
  const [bundledTools, sourceTools] = await Promise.all([bundled.listTools(), source.listTools()]);
  expect(bundledTools.tools.length).toBeGreaterThan(10);
  expect(bundledTools).toEqual(sourceTools);
  // A client can call a name directly without relying on discovery.
  for (const client of [bundled, source]) {
    await expect(
      client.callTool({ name: "bus_prepare_watch", arguments: { address: "chatgpt/bundle-a" } })
    ).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining("Tool 'bus_prepare_watch' not found"),
    });
  }
});

test("source and relocated bundle serve the authored skill over modern MCP", async () => {
  const expected = authoredSkill(repo);
  for (const kind of ["source", "bundle"] as const) {
    const version = kind === "source" ? `${VERSION}+source` : ID;
    const client = modernHttp(
      `http://127.0.0.1:${servers[kind]!.port}/mcp`,
      `skill-${kind}`,
      {},
      { name: "agent-bus", version }
    );
    await verifySkillWire(client, expected);
    for (const headers of [{ host: "other.invalid" }, { origin: "https://other.invalid" }]) {
      for (const uri of [
        "skill://agent-bus/SKILL.md",
        "skill://agent-bus/references/runtimes.md",
      ]) {
        const response = await modernRequest(
          `http://127.0.0.1:${servers[kind]!.port}/mcp`,
          "skill-admission",
          1,
          "resources/read",
          { uri },
          headers
        );
        expect(response.status).toBe(403);
        expect((await response.text()) === "").toBe(true);
      }
    }
  }
}, 30_000);

test("an opted-in Effect client discovers and verifies the bundled skill", async () => {
  const expected = authoredSkill(repo);
  for (const protocol of [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25]) {
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* McpClient.McpClient;
        const skills = yield* client.listSkills();
        expect(skills.map((skill) => skill.uri)).toEqual(["skill://agent-bus/SKILL.md"]);
        const skill = yield* client.getSkill({ uri: "skill://agent-bus/SKILL.md" });
        const children = yield* client.readResourceDirectory({
          uri: "skill://agent-bus/references",
        });
        expect(children).toHaveLength(6);
        for (const [relative, text] of Object.entries(expected)) {
          const uri = `skill://agent-bus/${relative}`;
          const result = yield* client.readSkillResource({ skill, uri });
          expect(result.contents).toHaveLength(1);
          const content = result.contents[0];
          expect(content?.uri).toBe(uri);
          expect(content?.mimeType).toBe("text/markdown");
          expect(content !== undefined && "text" in content && content.text === text).toBe(true);
        }
      }).pipe(
        Effect.provide(
          McpClient.layerHttp({
            name: "skill-client",
            version: "1",
            url: `http://127.0.0.1:${servers.bundle!.port}/mcp`,
            protocol,
            extensions: { skills: true },
          }).pipe(Layer.provide(FetchHttpClient.layer))
        )
      )
    );
  }
}, 30_000);

test("bundled and source serve refuse alike, and the bundle answers a pinned query", async () => {
  const both = async (name: string, args: Record<string, unknown>) =>
    Promise.all(
      [servers.bundle!, servers.source!].map((server) =>
        server.client.callTool({ name, arguments: args })
      )
    );
  for (const [name, args] of [
    ["bus_read", { address: "claude/nobody", session: "s-nobody" }],
    ["bus_publish", { from: "claude/nobody", session: "s-nobody", to: ["*"], body: "x" }],
    ["bus_query", { query: "SELECT * WHERE { SERVICE <urn:example> { ?s ?p ?o } }" }],
  ] as const) {
    const [bundled, source] = await both(name, args);
    expect(bundled?.isError).toBe(true);
    expect(bundled?.content).toEqual(source?.content);
  }
  const listing = await servers.bundle!.client.callTool({ name: "bus_queries", arguments: {} });
  const head = (listing.structuredContent as { headT?: unknown } | undefined)?.headT;
  expect(Number.isInteger(head)).toBe(true);
  const pinned = await servers.bundle!.client.callTool({
    name: "bus_query",
    arguments: { query: "SELECT ?id WHERE { ?m a bus:Message ; bus:id ?id } LIMIT 1", t: head },
  });
  expect(pinned.isError).not.toBe(true);
  expect((pinned.structuredContent as { t?: unknown } | undefined)?.t).toBe(head);
});

test("the bundled CLI joins and publishes, its hooks wake and recover, and source reads the mail", async () => {
  const join1 = await run("bundle", [
    "join",
    "--address",
    "claude/release-a",
    "--runtime",
    "claude",
    "--session",
    "s-release-a",
  ]);
  expect(join1).toMatchObject({ code: 0, stdout: "joined as claude/release-a; topics: []" });
  const join2 = await run("bundle", [
    "join",
    "--address",
    "codex/release-b",
    "--runtime",
    "codex",
    "--session",
    "s-release-b",
  ]);
  expect(join2.code).toBe(0);
  const published = await run("bundle", [
    "publish",
    "--from",
    "codex/release-b",
    "--to",
    "claude/release-a",
    "--body",
    "release wake",
    "--session",
    "s-release-b",
  ]);
  expect(published.code).toBe(0);
  const id = published.stdout;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(published.stderr).toBe("");
  const unreachable = await run("bundle", [
    "publish",
    "--from",
    "codex/release-b",
    "--to",
    "claude/release-absent",
    "--body",
    "no one joined",
    "--session",
    "s-release-b",
  ]);
  expect(unreachable.code).toBe(0);
  // The id stays the only stdout line; the notice goes to stderr.
  expect(unreachable.stdout).toMatch(/^[0-9a-f-]{36}$/);
  expect(unreachable.stderr).toMatch(/^claude\/release-absent: not-joined at t=\d+$/);

  const wake = await run(
    "bundle",
    ["claude-wake"],
    JSON.stringify({ session_id: "s-release-a", hook_event_name: "Stop" })
  );
  expect(wake.code).toBe(2);
  expect(wake.stderr).toContain("claude/release-a");
  const compact = await run(
    "bundle",
    ["compact-context", "--runtime", "claude"],
    JSON.stringify({
      session_id: "s-release-a",
      hook_event_name: "SessionStart",
      source: "compact",
      cwd: decoy,
    })
  );
  expect(compact.code).toBe(0);
  expect(compact.stdout).toContain('"claude/release-a"');

  // The wake marked nothing read: the address's own server delivers the mail once.
  const read = await servers.bundle!.client.callTool({
    name: "bus_read",
    arguments: { address: "claude/release-a", session: "s-release-a" },
  });
  const delivered = (read.structuredContent as { messages: Array<{ id: string; body: string }> })
    .messages;
  expect(delivered.map((message) => [message.id, message.body])).toEqual([[id, "release wake"]]);
  // What the bundle wrote, the source server decodes alike: one ledger, one law.
  const histories = await Promise.all(
    [servers.bundle!, servers.source!].map((server) =>
      server.client.callTool({
        name: "bus_history",
        arguments: { participant: "claude/release-a" },
      })
    )
  );
  expect(histories[1]!.isError).not.toBe(true);
  expect(histories[1]!.structuredContent).toEqual(histories[0]!.structuredContent);
  expect(
    (histories[1]!.structuredContent as { messages: Array<{ id: string }> }).messages.map(
      (message) => message.id
    )
  ).toEqual([id]);
}, 30_000);

test("a new manual station pairs once and replays the same receipt after restart", async () => {
  const writer = servers.source!;
  const authority = join(writer.dir, "station");
  const dir = participant();
  const identity = join(dir, "installation-id");
  const keys = join(dir, "station");
  const { installation, ledger, incarnation, era, anchor } = JSON.parse(
    readFileSync(join(writer.dir, ".serve-binding-v1"), "utf8")
  );
  mkdirSync(keys, { mode: 0o700 });
  writeFileSync(
    join(keys, "target.json"),
    JSON.stringify({
      station: peer,
      authority: installation,
      ledger,
      incarnation,
      era,
      anchor,
    }),
    { mode: 0o600 }
  );
  copyFileSync(join(authority, "authority.pem"), join(keys, "authority.pem"));
  symlinkSync(join(authority, "bus.sock"), join(keys, "bus.sock"));
  const secret = peer + ".key";
  writeFileSync(join(keys, secret), randomBytes(32).toString("hex"), { mode: 0o600 });
  expect(stationCommand("claim-station").exitCode).toBe(1);
  expect(existsSync(identity)).toBe(false);
  copyFileSync(join(authority, secret), join(keys, secret));
  const launcher = join(root, "manual");
  writeFileSync(launcher, releaseLauncher(join(root, "relocated"), process.execPath, "station"), {
    mode: 0o755,
  });
  const command = sourceIsolated([launcher, "serve"], repo, [
    join(writer.dir, "fluree-token"),
    join(authority, "authority.key"),
  ]);
  const env = cleanEnv({ dir, port: 0 });
  // Even a correctly paired direct launch cannot use an unclaimed identity.
  expect(await refused(command, env)).toContain("installation");
  expect(stationCommand("claim-station").exitCode).toBe(0);
  expect(stationCommand("claim-station").exitCode).toBe(1);
  expect(stationCommand("prepare-station").exitCode).toBe(1);
  expect(readFileSync(identity, "utf8")).toBe(peer + "\n");
  for (const file of ["config.json", "fluree-token", ".serve-binding-v1"])
    expect(existsSync(join(dir, file))).toBe(false);

  const serve = async <A>(use: (client: Client) => Promise<A>) => {
    const child = spawnSupervised(command, { cwd: decoy, env, stderr: "ignore" });
    const client = new Client({ name: "manual-participant", version: "1" });
    try {
      const address = await Effect.runPromise(
        Effect.promise(() => firstLine(child.stdout)).pipe(Effect.timeout("5 seconds"))
      );
      await client.connect(new StreamableHTTPClientTransport(new URL(address)));
      return await use(client);
    } finally {
      await client.close().catch(() => undefined);
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  };
  const ok = async (client: Client, name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    return result.structuredContent;
  };
  const published = Schema.decodeUnknownSync(Published);
  const batch = Schema.decodeUnknownSync(ReadResult);
  const sender = { address: "fixture/sender", session: "sender" };
  const reader = { address: "fixture/participant", session: "reader" };
  const read = { ...reader, readId: Bun.randomUUIDv7() };
  const send = (body: string) =>
    ok(writer.client, "bus_publish", {
      from: sender.address,
      session: sender.session,
      to: [reader.address],
      body,
    });
  await ok(writer.client, "bus_join", { ...sender, runtime: "other", cwd: decoy });
  const first = await serve(async (client) => {
    await ok(client, "bus_join", { ...reader, runtime: "other", cwd: decoy });
    const { id } = published(await send("first"));
    const received = batch(await ok(client, "bus_read", read));
    expect(received).toMatchObject({
      messages: [{ id }],
      receipt: { readId: read.readId, replayed: false },
    });
    const reply = published(
      await ok(client, "bus_publish", {
        from: reader.address,
        session: reader.session,
        to: [sender.address],
        body: "heard",
        replyTo: id,
      })
    );
    expect(await ok(writer.client, "bus_read", sender)).toMatchObject({
      messages: [{ id: reply.id, replyTo: id, body: "heard" }],
    });
    return received;
  });
  const next = published(await send("next"));
  await serve(async (client) => {
    const replay = batch(await ok(client, "bus_read", read));
    expect(replay.messages).toEqual(first.messages);
    expect(replay.receipt).toEqual({ ...first.receipt!, replayed: true });
    expect(await ok(client, "bus_read", { ...reader, readId: replay.nextReadId })).toMatchObject({
      messages: [{ id: next.id, body: "next" }],
      receipt: { replayed: false },
    });
  });
}, 30_000);

test("neither run loaded the decoy directory's modules or dotenv", () => {
  // A loaded .env would have moved both servers to port 9 and nothing would have answered.
  expect(existsSync(poisonMark)).toBe(false);
});

test("the bundle is self-contained and names no build or home path", () => {
  for (const entry of [cliJs, stationJs]) {
    const code = readFileSync(entry, "utf8");
    expect(externalImports(code)).toEqual([]);
    expect(code.includes(repo)).toBe(false);
    expect(code.includes(homedir())).toBe(false);
  }
  // The scanner itself sees an external import in each form a bundle could keep.
  for (const form of [
    'import{x}from"sparqljs";',
    'const m=await import("effect");',
    'const r=require("@effect/platform");',
    'import "left-pad";',
  ])
    expect(externalImports(`${form}import{y}from"node:fs";require("path");`)).toHaveLength(1);
});
