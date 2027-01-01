/**
 * `release status` agrees only on exact live bindings of the launcher's release
 * (docs/frames/release-packaging.md): one agreeing baseline, then one change per
 * row. Launchd and running services are simulated. Disposable client executables
 * exercise the native listing path. `rehearse:release` uses the real clients.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bindingsOf,
  type ClientList,
  clientBin,
  clientPlugin,
  type Launchd,
  main,
  marketplaceDir,
  nativeClientList,
  pendingStart,
  releaseLauncher,
  removeOwned,
  sha256,
  status,
} from "../scripts/release.ts";
import { identify } from "./processes.ts";

const SERVE = "test.agent-bus-status";
const VIEWER = `${SERVE}.viewer`;
const ID = "1.0.0-aaaaaaaaaaaa";
let root: string;
let R: string;
let bun: string;
const writer = { path: "app/cli.js", sha256: sha256("writer") };
function writeRuntime(release: string, files = [writer]) {
  mkdirSync(join(release, "app"), { recursive: true });
  writeFileSync(join(release, writer.path), "writer");
  writeFileSync(
    join(release, "manifest.json"),
    JSON.stringify({ bun: { sha256: sha256("approved") }, files })
  );
}
let world: World;

type World = {
  serve: "running" | "stopped" | "absent" | "error";
  serveCommand: string;
  viewer: "running" | "absent";
  viewerCommand: string;
  claude: { status: number; stdout: string } | null;
  codex: { status: number; stdout: string } | null;
};

const claudeList = (...versions: string[]) =>
  claudeEntries(versions.map((version) => ({ version })));
const claudeEntries = (entries: Array<Record<string, unknown>>) => ({
  status: 0,
  stdout: JSON.stringify(
    entries.map((entry) => ({ id: "agent-bus@agent-bus", enabled: true, ...entry }))
  ),
});
const codexList = (...versions: string[]) => codexEntries(versions.map((version) => ({ version })));
const codexEntries = (entries: Array<Record<string, unknown>>) => ({
  status: 0,
  stdout: JSON.stringify({
    installed: entries.map((entry) => ({
      pluginId: "agent-bus@agent-bus",
      installed: true,
      enabled: true,
      ...entry,
    })),
    available: [],
  }),
});

const paths = () => ({
  launcher: join(root, "bin/agent-bus"),
  marketplace: join(root, "data/marketplace"),
  viewerPlist: join(root, `${VIEWER}.plist`),
  bindings: join(root, "data/bindings"),
});

function writeViewerJob(release: string) {
  const job = {
    Label: VIEWER,
    ProgramArguments: [
      "/usr/bin/env",
      "-i",
      "AGENT_BUS_VIEWER_PORT=4999",
      bun,
      "--no-env-file",
      `${release}/app/dist/viewer/main.js`,
    ],
    WorkingDirectory: `${release}/app`,
  };
  writeFileSync(paths().viewerPlist, JSON.stringify(job));
  expect(spawnSync("/usr/bin/plutil", ["-convert", "xml1", paths().viewerPlist]).status).toBe(0);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "agent-bus-release-status-")));
  R = join(root, "data/releases", ID);
  writeRuntime(R);
  mkdirSync(join(root, "bin"));
  bun = join(root, "bin/bun");
  writeFileSync(bun, "approved", { mode: 0o755 });
  mkdirSync(paths().marketplace, { recursive: true });
  writeFileSync(paths().launcher, releaseLauncher(R, bun));
  symlinkSync(join(R, "plugin"), join(paths().marketplace, "plugin"));
  writeViewerJob(R);
  world = {
    serve: "running",
    serveCommand: `${bun} --no-env-file --config=${R}/app/bunfig.toml ${R}/app/cli.js serve`,
    viewer: "running",
    viewerCommand: `${bun} --no-env-file ${R}/app/dist/viewer/main.js`,
    claude: claudeList(ID),
    codex: codexList(ID),
  };
});
afterEach(() => removeOwned(root));

const launchd: Launchd = (args) => {
  const label = args[1]!.split("/").at(-1);
  const state = label === SERVE ? world.serve : label === VIEWER ? world.viewer : "absent";
  if (state === "error") return { status: 5 };
  if (state === "absent") return { status: 113 };
  const pid = state === "running" ? `\tpid = ${label === SERVE ? 100 : 200}\n` : "";
  return { status: 0, stdout: `gui/501/${label} = {\n\tstate = ${state}\n${pid}}\n` };
};
const processOf = (pid: string) =>
  pid === "100" ? world.serveCommand : pid === "200" ? world.viewerCommand : null;
const clients: ClientList = (client) => world[client];

const report = (inspect: ClientList = clients) =>
  status({ ...paths(), label: SERVE, viewerLabel: VIEWER, clients: inspect, launchd, processOf });

test("every surface exactly on the launcher's release agrees", () => {
  expect(report()).toMatchObject({
    launcher: "release",
    launcherRelease: ID,
    marketplace: "release",
    pluginRelease: ID,
    serve: "running",
    serveRelease: ID,
    viewer: "release",
    viewerJob: "running",
    viewerRunningRelease: ID,
    viewerStartPending: false,
    claudePlugin: {
      state: "installed",
      marketplaces: ["agent-bus"],
      versions: [ID],
      enabled: true,
    },
    codexPlugin: { state: "installed", marketplaces: ["agent-bus"], versions: [ID], enabled: true },
    codexRemoteCatalogue: "not-checked",
    agree: true,
  });
});

test("a station agrees only with the same sealed entry and running role", () => {
  const path = "app/station.js";
  const station = { path, sha256: sha256("station") };
  writeRuntime(R, [writer, station]);
  writeFileSync(join(R, path), "station");
  const launcher = releaseLauncher(R, bun, "station");
  writeFileSync(paths().launcher, launcher);
  expect(report()).toMatchObject({
    launcherRole: "station",
    serveRole: "writer",
    serveRelease: ID,
    agree: false,
  });
  const running = world.serveCommand.replace("app/cli.js", path);
  world.serveCommand = running;
  expect(report()).toMatchObject({
    launcherRole: "station",
    serveRole: "station",
    serveRelease: ID,
    agree: true,
  });
  world.serveCommand += " --extra";
  expect(report()).toMatchObject({ serveRole: null, agree: false });
  world.serveCommand = running;
  writeFileSync(paths().launcher, releaseLauncher(R, bun));
  expect(report()).toMatchObject({ launcherRole: "writer", serveRole: "station", agree: false });
  writeFileSync(paths().launcher, launcher + releaseLauncher(R, bun));
  expect(report()).toMatchObject({ launcher: "foreign", launcherRole: null, agree: false });
  writeFileSync(paths().launcher, launcher);
  writeRuntime(R, [writer, station, station]);
  expect(report().agree).toBe(false);
  writeRuntime(R, [writer, station]);
  writeFileSync(join(R, path), "wrong bytes");
  expect(report().agree).toBe(false);
  rmSync(join(R, path));
  expect(report().agree).toBe(false);
});

const other = (path: string) => path.replace(`${root}/data/`, `${root}/other/`);
const disagreements: Array<[string, () => void]> = [
  ["writer entry is missing", () => rmSync(join(R, writer.path))],
  ["host Bun changed after installation", () => writeFileSync(bun, "replacement")],
  ["serve loaded but not running", () => (world.serve = "stopped")],
  ["serve not loaded", () => (world.serve = "absent")],
  ["serve that launchd cannot report", () => (world.serve = "error")],
  [
    "serve from a same-named release elsewhere",
    () => (world.serveCommand = other(world.serveCommand)),
  ],
  [
    "serve on another Bun",
    () => (world.serveCommand = world.serveCommand.replace(bun, "/opt/bun/bin/bun")),
  ],
  [
    "serve without the release's config",
    () => (world.serveCommand = world.serveCommand.replace(/ --config=\S+/, "")),
  ],
  [
    "a viewer running a same-named release elsewhere",
    () => (world.viewerCommand = other(world.viewerCommand)),
  ],
  ["a configured viewer not running", () => (world.viewer = "absent")],
  ["a viewer job bound to another root", () => writeViewerJob(other(R))],
  [
    "a plugin link to a same-named release elsewhere",
    () => {
      rmSync(join(paths().marketplace, "plugin"));
      symlinkSync(join(other(R), "plugin"), join(paths().marketplace, "plugin"));
    },
  ],
  ["Claude without the plugin", () => (world.claude = claudeList())],
  ["Claude on another release", () => (world.claude = claudeList("1.0.0-bbbbbbbbbbbb"))],
  [
    "Codex holding an old version beside this one",
    () => (world.codex = codexList("1.0.0-bbbbbbbbbbbb", ID)),
  ],
  [
    "Claude holding duplicate identical registrations of this release",
    () => (world.claude = claudeList(ID, ID)),
  ],
  [
    "Codex holding duplicate identical registrations of this release",
    () => (world.codex = codexList(ID, ID)),
  ],
  ["a client that cannot answer", () => (world.codex = { status: 1, stdout: "" })],
  [
    "Claude holding the plugin disabled",
    () => (world.claude = claudeEntries([{ version: ID, enabled: false }])),
  ],
  [
    "Codex holding the plugin disabled",
    () => (world.codex = codexEntries([{ version: ID, enabled: false }])),
  ],
  [
    "Claude enabled in one scope and disabled in another",
    () => (world.claude = claudeEntries([{ version: ID }, { version: ID, enabled: false }])),
  ],
  [
    "a client listing without an enabled state",
    () => (world.claude = claudeEntries([{ version: ID, enabled: undefined }])),
  ],
  ["a client that answers nonsense", () => (world.claude = { status: 0, stdout: "{}" })],
  [
    "Claude holding agent-bus@rawr-hq beside standalone agent-bus@agent-bus at the same version",
    () =>
      (world.claude = claudeEntries([{ version: ID }, { id: "agent-bus@rawr-hq", version: ID }])),
  ],
  [
    "an unfinished viewer start",
    () => {
      mkdirSync(paths().bindings, { recursive: true });
      writeFileSync(pendingStart(paths().bindings, VIEWER), `${VIEWER}\n`);
    },
  ],
];

for (const [name, change] of disagreements)
  test(`does not agree with ${name}`, () => {
    change();
    expect(report().agree).toBe(false);
  });

test("unknown is reported as unknown, never as absent or empty", () => {
  world.serve = "error";
  world.codex = { status: 1, stdout: "" };
  const result = report();
  expect(result.serve).toBe("unknown");
  expect(result.codexPlugin).toEqual({ state: "unknown" });
});

// Never let a fixture read the operator's config or use unfiltered Codex discovery.
function inspectClients(
  claude: string,
  codex: string,
  limits: { timeout?: number; maxBuffer?: number } = {}
) {
  return nativeClientList(
    { claude, codex },
    {
      ...limits,
      environment: { ...process.env, CODEX_HOME: root },
    }
  );
}

const sourceConfig = (name: string) =>
  `[marketplaces."${name}"]\nsource_type = "local"\nsource = ${JSON.stringify(root)}\n`;
const registration = (name: string, enabled = true) =>
  `[plugins."agent-bus@${name}"]\nenabled = ${enabled}\n`;
const market = (name: string) => ({
  name,
  root,
  marketplaceSource: { sourceType: "local", source: root },
});
const busRow = (name: string) => ({
  pluginId: `agent-bus@${name}`,
  name: "agent-bus",
  marketplaceName: name,
  version: ID,
  installed: true,
  enabled: true,
  source: { source: "local", path: root },
});
const nativeRows = (...rows: unknown[]) => JSON.stringify({ installed: rows, available: [] });
const nativeListing = () => nativeRows(busRow("agent-bus"));

function pluginClient(
  name: "claude" | "codex",
  output: string,
  afterWrite = "",
  {
    config = sourceConfig("agent-bus") + registration("agent-bus"),
    discovery = JSON.stringify({ marketplaces: [market("agent-bus")] }),
    afterDiscovery = "",
    other = nativeRows(),
  } = {}
) {
  const path = join(root, "bin", name);
  if (name === "codex") writeFileSync(join(root, "config.toml"), config);
  writeFileSync(
    path,
    `#!/usr/bin/env bun
import { writeFileSync, writeSync } from "node:fs";
import { exitWithParent } from ${JSON.stringify(join(import.meta.dir, "processes.ts"))};
const command = process.argv.slice(2).join(" ");
if (${name === "claude"}) {
  if (command !== "plugin list --json") process.exit(1);
  writeSync(1, ${JSON.stringify(output)});
} else {
  if (process.env.CODEX_HOME !== ${JSON.stringify(root)} || process.cwd() !== "/") process.exit(1);
  if (command === "plugin marketplace list --json") {
    writeSync(1, ${JSON.stringify(discovery)});
    ${afterDiscovery}
    process.exit(0);
  }
  if (command === "plugin list --marketplace agent-bus --json") writeSync(1, ${JSON.stringify(output)});
  else if (command === "plugin list --marketplace other --json") writeSync(1, ${JSON.stringify(other)});
  else process.exit(1);
}
${afterWrite}
`,
    { mode: 0o755 }
  );
  return path;
}

test("native discovery inspects every local market and keeps private rows out of status", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout);
  const discovery = JSON.stringify({ marketplaces: [market("agent-bus"), market("other")] });
  const codex = pluginClient("codex", nativeListing(), "", {
    discovery,
    other: nativeRows({ pluginId: "private-detail@other", installed: false }),
  });
  const inspect = inspectClients(claude, codex);
  expect(report(inspect).agree).toBe(true);
  expect(JSON.stringify(inspect("codex"))).not.toContain("private-detail");
  pluginClient("codex", nativeListing(), "", {
    discovery,
    config: registration("agent-bus") + registration("other"),
    other: nativeRows(busRow("other")),
  });
  expect(report(inspect)).toMatchObject({
    codexPlugin: { state: "installed", marketplaces: ["agent-bus", "other"], versions: [ID, ID] },
    agree: false,
  });
  pluginClient("codex", nativeRows({ ...busRow("agent-bus"), enabled: false }), "", {
    config: registration("agent-bus", false),
  });
  expect(report(inspect)).toMatchObject({
    codexPlugin: { state: "installed", enabled: false },
    agree: false,
  });
});

test("only a complete local inventory can establish absence or agreement", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout);
  const empty = JSON.stringify({ marketplaces: [] });
  const codex = pluginClient("codex", nativeRows(), "", { config: "", discovery: empty });
  const inspect = inspectClients(claude, codex);
  expect(report(inspect).codexPlugin).toEqual({ state: "absent" });
  const row = busRow("agent-bus");
  for (const [output, options] of [
    [nativeRows(), { config: sourceConfig("other"), discovery: empty }],
    [nativeRows(), { config: registration("other"), discovery: empty }],
    [nativeListing(), { config: registration("agent-bus") + sourceConfig("other") }],
    [nativeListing(), { config: registration("agent-bus") + registration("other", false) }],
    [nativeListing(), { config: "" }],
    [nativeListing(), { config: "[private-detail" }],
    [nativeListing(), { config: registration("agent-bus", false) }],
    [nativeListing(), { discovery: "{}" }],
    [
      nativeListing(),
      { afterDiscovery: `writeFileSync(${JSON.stringify(join(root, "config.toml"))}, "");` },
    ],
    [
      nativeListing(),
      {
        config: registration("agent-bus"),
        discovery: JSON.stringify({
          marketplaces: [
            {
              ...market("agent-bus"),
              marketplaceSource: { sourceType: "local", source: join(root, "private-detail") },
            },
          ],
        }),
      },
    ],
    [
      nativeListing(),
      { discovery: JSON.stringify({ marketplaces: [market("agent-bus"), market("agent-bus")] }) },
    ],
    [
      nativeListing(),
      {
        discovery: JSON.stringify({
          marketplaces: [{ ...market("agent-bus"), root: join(root, "private-detail") }],
        }),
      },
    ],
    [
      nativeListing(),
      {
        discovery: JSON.stringify({ marketplaces: [market("agent-bus"), market("other")] }),
        other: "private-detail",
      },
    ],
    [nativeRows(), {}],
    [nativeRows(row, row), {}],
    [nativeRows({ ...row, installed: false }), {}],
    [nativeRows({ ...row, marketplaceName: "other" }), {}],
    [nativeRows({ ...row, source: { source: "local", path: join(root, "private-detail") } }), {}],
  ] as const) {
    pluginClient("codex", output, "", options);
    const result = report(inspect);
    expect(result).toMatchObject({
      claudePlugin: { state: "installed" },
      codexPlugin: { state: "unknown", reason: "incomplete" },
      agree: false,
    });
    expect(JSON.stringify(result)).not.toContain("private-detail");
  }
});

test("Codex shares its deadline across discovery and listing and reaps a slow child", () => {
  const pid = join(root, "client.pid");
  const completed = join(root, "completed");
  const claude = pluginClient("claude", claudeList(ID).stdout);
  const codex = pluginClient(
    "codex",
    nativeListing(),
    `exitWithParent(); writeFileSync(${JSON.stringify(pid)}, String(process.pid)); Bun.sleepSync(700); writeFileSync(${JSON.stringify(completed)}, "");`,
    { afterDiscovery: "exitWithParent(); Bun.sleepSync(500);" }
  );
  const result = report(inspectClients(claude, codex, { timeout: 1000 }));
  expect(identify(Number(readFileSync(pid, "utf8")))).toBeUndefined();
  expect(existsSync(completed)).toBe(false);
  expect(result).toMatchObject({
    claudePlugin: { state: "installed" },
    codexPlugin: { state: "unknown", reason: "timeout" },
    agree: false,
  });
});

test("Codex counts output across discovery and listing even when both fit individually", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout);
  const codex = pluginClient("codex", nativeListing() + " ".repeat(700), "", {
    discovery: JSON.stringify({ marketplaces: [market("agent-bus")] }) + " ".repeat(700),
  });
  expect(report(inspectClients(claude, codex, { maxBuffer: 1400 }))).toMatchObject({
    codexPlugin: { state: "unknown", reason: "output-limit" },
    agree: false,
  });
});

const remoteWarning =
  'writeSync(2, "Warning: failed to list remote marketplace plugins: private-detail\\n");';

test("a remote warning neither invalidates nor establishes local Codex coverage", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout);
  const codex = pluginClient("codex", nativeListing(), remoteWarning, {
    afterDiscovery: remoteWarning,
  });
  const inspect = inspectClients(claude, codex);
  const result = report(inspect);
  expect(result).toMatchObject({
    codexPlugin: { state: "installed", versions: [ID] },
    codexRemoteCatalogue: "not-checked",
    agree: true,
  });
  expect(JSON.stringify(result)).not.toContain("private-detail");
  pluginClient("codex", nativeRows(), remoteWarning, { config: "" });
  expect(report(inspect).codexPlugin).toEqual({ state: "absent" });
  pluginClient("codex", nativeRows(), remoteWarning);
  expect(report(inspect)).toMatchObject({
    codexPlugin: { state: "unknown", reason: "incomplete" },
    codexRemoteCatalogue: "not-checked",
    agree: false,
  });
});

test("local Codex load errors still block agreement on exit zero", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout);
  for (const [afterDiscovery, afterListing] of [
    ['writeSync(2, "Error: failed to load marketplace(s): private-detail\\n");', ""],
    [
      "",
      `${remoteWarning} writeSync(2, "Warning: failed to load configured marketplace snapshot(s): private-detail\\n");`,
    ],
  ] as const) {
    const codex = pluginClient("codex", nativeListing(), afterListing, { afterDiscovery });
    const result = report(inspectClients(claude, codex));
    expect(result).toMatchObject({
      claudePlugin: { state: "installed", versions: [ID] },
      codexPlugin: { state: "unknown", reason: "incomplete" },
      codexRemoteCatalogue: "not-checked",
      agree: false,
    });
    expect(JSON.stringify(result)).not.toContain("private-detail");
  }
});

test("a local market using Codex's remote filter name cannot trigger a remote query", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout);
  const codex = pluginClient("codex", nativeListing(), "", {
    discovery: JSON.stringify({
      marketplaces: [market("agent-bus"), market("openai-curated-remote")],
    }),
  });
  // The fixture exits nonzero for any remote invocation, which would give "failed".
  expect(report(inspectClients(claude, codex))).toMatchObject({
    codexPlugin: { state: "unknown", reason: "incomplete" },
    codexRemoteCatalogue: "not-checked",
    agree: false,
  });
});

test("native status needs successful exits from both clients even with matching output", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout);
  const codex = pluginClient("codex", nativeListing(), 'writeSync(2, "Warning: unrelated\\n");');
  const inspect = inspectClients(claude, codex);
  expect(report(inspect).agree).toBe(true);
  pluginClient("codex", nativeListing(), `${remoteWarning} process.exit(7);`);
  expect(report(inspect)).toMatchObject({
    codexPlugin: { state: "unknown", reason: "failed" },
    agree: false,
  });
});

test("native status reaps a stalled client and still inspects its peer", () => {
  const pid = join(root, "client.pid");
  const fallback = join(root, "exited-naturally");
  const claude = pluginClient(
    "claude",
    claudeList(ID).stdout,
    `exitWithParent();
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pid)}, String(process.pid));
setTimeout(() => {
  writeFileSync(${JSON.stringify(fallback)}, "");
  process.exit(0);
}, 4000);`
  );
  const codex = pluginClient("codex", nativeListing());
  const result = report(inspectClients(claude, codex, { timeout: 750 }));
  expect(identify(Number(readFileSync(pid, "utf8")))).toBeUndefined();
  expect(existsSync(fallback)).toBe(false);
  expect(result).toMatchObject({
    launcherRelease: ID,
    serveRelease: ID,
    claudePlugin: { state: "unknown", reason: "timeout" },
    codexPlugin: { state: "installed", versions: [ID] },
    agree: false,
  });
});

test("native status rejects a signalled client and an oversized listing despite valid JSON", () => {
  const claude = pluginClient("claude", claudeList(ID).stdout + " ".repeat(2048));
  const codex = pluginClient("codex", nativeListing(), 'process.kill(process.pid, "SIGKILL");');
  expect(report(inspectClients(claude, codex, { maxBuffer: 1024 }))).toMatchObject({
    claudePlugin: { state: "unknown", reason: "output-limit" },
    codexPlugin: { state: "unknown", reason: "signal" },
    agree: false,
  });
});

test("a client excluded on purpose is reported and does not block agreement", () => {
  world.codex = null;
  const result = report();
  expect(result.codexPlugin).toEqual({ state: "excluded" });
  expect(result.codexRemoteCatalogue).toBe("not-checked");
  expect(result.agree).toBe(true);
});

test("a client that cannot be found is unknown, never absent or excluded", () => {
  // Neither named nor on PATH, or named at a path that does not exist.
  for (const bin of [clientBin(undefined, null), join(root, "missing-claude")]) {
    const list = nativeClientList({ claude: bin, codex: null });
    expect(clientPlugin(list, "claude")).toEqual({ state: "unknown" });
  }
  expect(clientBin("none", "/usr/bin/claude")).toBeNull();
  expect(clientBin(undefined, "/usr/bin/claude")).toBe("/usr/bin/claude");
  expect(clientBin("/opt/claude", null)).toBe("/opt/claude");
  // An unknown client in the report does not agree.
  world.codex = { status: 127, stdout: "" };
  expect(report()).toMatchObject({ codexPlugin: { state: "unknown" }, agree: false });
});

test("an absent viewer agrees only while nothing runs under its label", () => {
  rmSync(paths().viewerPlist);
  world.viewer = "absent";
  expect(report()).toMatchObject({ viewer: "absent", viewerJob: "absent", agree: true });
  world.viewer = "running";
  expect(report().agree).toBe(false);
});

test("an unfinished viewer start is found beside the release without naming a directory", () => {
  expect(bindingsOf(R)).toBe(paths().bindings);
  mkdirSync(paths().bindings, { recursive: true });
  writeFileSync(pendingStart(paths().bindings, VIEWER), `${VIEWER}\n`);
  const unnamed = () =>
    status({
      ...paths(),
      bindings: join(root, "elsewhere"),
      label: SERVE,
      viewerLabel: VIEWER,
      clients,
      launchd,
      processOf,
    });
  expect(unnamed()).toMatchObject({ viewerStartPending: true, agree: false });
  // Beside the viewer's release when the launcher names none.
  rmSync(pendingStart(paths().bindings, VIEWER));
  writeFileSync(paths().launcher, '#!/bin/sh\nexec /somewhere/else "$@"\n');
  writeViewerJob(other(R));
  mkdirSync(bindingsOf(other(R)), { recursive: true });
  writeFileSync(pendingStart(bindingsOf(other(R)), VIEWER), `${VIEWER}\n`);
  expect(unnamed().viewerStartPending).toBe(true);
});

const rawrClaudeEntries = (entries: Array<Record<string, unknown>>) => ({
  status: 0,
  stdout: JSON.stringify([
    { id: "dev@rawr-hq", version: "1.0.0", enabled: true },
    ...entries.map((entry) => ({
      id: "agent-bus@rawr-hq",
      version: "1.0.0",
      enabled: true,
      ...entry,
    })),
  ]),
});
const rawrCodexEntries = (entries: Array<Record<string, unknown>>) => ({
  status: 0,
  stdout: JSON.stringify({
    installed: [
      {
        pluginId: "dev@rawr-hq",
        name: "dev",
        marketplaceName: "rawr-hq",
        version: "1.0.0",
        installed: true,
        enabled: true,
      },
      ...entries.map((entry) => ({
        pluginId: "agent-bus@rawr-hq",
        name: "agent-bus",
        marketplaceName: "rawr-hq",
        version: "1.0.0",
        installed: true,
        enabled: true,
        ...entry,
      })),
    ],
    available: [],
  }),
});

test("curated rawr-hq plugin installations agree once the standalone marketplace is retired", () => {
  rmSync(paths().marketplace, { recursive: true, force: true });
  world.claude = rawrClaudeEntries([{}]);
  world.codex = rawrCodexEntries([{}]);

  expect(report()).toMatchObject({
    launcher: "release",
    launcherRelease: ID,
    marketplace: "absent",
    pluginRelease: null,
    serve: "running",
    serveRelease: ID,
    viewer: "release",
    viewerJob: "running",
    viewerRunningRelease: ID,
    viewerStartPending: false,
    claudePlugin: {
      state: "installed",
      marketplaces: ["rawr-hq"],
      versions: ["1.0.0"],
      enabled: true,
    },
    codexPlugin: {
      state: "installed",
      marketplaces: ["rawr-hq"],
      versions: ["1.0.0"],
      enabled: true,
    },
    agree: true,
  });

  // Explicit `--marketplace none` agrees with rawr-hq clients (including one excluded client)
  // and when both clients are excluded, while refusing standalone `agent-bus@agent-bus` clients.
  world.codex = null;
  expect(
    status({
      ...paths(),
      marketplace: null,
      label: SERVE,
      viewerLabel: VIEWER,
      clients,
      launchd,
      processOf,
    })
  ).toMatchObject({
    marketplace: "excluded",
    pluginRelease: null,
    codexPlugin: { state: "excluded" },
    agree: true,
  });

  world.claude = null;
  expect(
    status({
      ...paths(),
      marketplace: null,
      label: SERVE,
      viewerLabel: VIEWER,
      clients,
      launchd,
      processOf,
    })
  ).toMatchObject({
    marketplace: "excluded",
    claudePlugin: { state: "excluded" },
    codexPlugin: { state: "excluded" },
    agree: true,
  });

  world.claude = claudeList(ID);
  world.codex = codexList(ID);
  expect(
    status({
      ...paths(),
      marketplace: null,
      label: SERVE,
      viewerLabel: VIEWER,
      clients,
      launchd,
      processOf,
    })
  ).toMatchObject({
    marketplace: "excluded",
    agree: false,
  });
});

const rawrDisagreements: Array<[string, () => void]> = [
  [
    "a leftover standalone marketplace link beside rawr-hq clients",
    () => {
      world.claude = rawrClaudeEntries([{ version: ID }]);
      world.codex = rawrCodexEntries([{ version: ID }]);
      mkdirSync(paths().marketplace, { recursive: true });
      symlinkSync(join(R, "plugin"), join(paths().marketplace, "plugin"));
    },
  ],
  [
    "an empty leftover standalone marketplace directory",
    () => mkdirSync(paths().marketplace, { recursive: true }),
  ],
  [
    "Claude holding both agent-bus@agent-bus and agent-bus@rawr-hq at the same version and enabled state",
    () => {
      world.claude = rawrClaudeEntries([
        { version: ID, enabled: true },
        { id: "agent-bus@agent-bus", version: ID, enabled: true },
      ]);
      world.codex = rawrCodexEntries([{ version: ID, enabled: true }]);
    },
  ],
  [
    "Codex holding both agent-bus@agent-bus and agent-bus@rawr-hq at the same version and enabled state",
    () => {
      world.claude = rawrClaudeEntries([{ version: ID, enabled: true }]);
      world.codex = rawrCodexEntries([
        { version: ID, enabled: true },
        {
          pluginId: "agent-bus@agent-bus",
          marketplaceName: "agent-bus",
          version: ID,
          enabled: true,
        },
      ]);
    },
  ],
  [
    "Codex retaining uninstalled agent-bus@agent-bus config residue alongside agent-bus@rawr-hq",
    () => {
      world.claude = rawrClaudeEntries([{ version: ID }]);
      world.codex = rawrCodexEntries([
        { version: ID },
        {
          pluginId: "agent-bus@agent-bus",
          marketplaceName: "agent-bus",
          version: ID,
          installed: false,
          enabled: false,
        },
      ]);
    },
  ],
  [
    "split clients between rawr-hq and standalone agent-bus at the same version",
    () => {
      world.claude = rawrClaudeEntries([{ version: ID }]);
      world.codex = codexList(ID);
    },
  ],
  [
    "divergent rawr-hq plugin versions across clients",
    () => (world.codex = rawrCodexEntries([{ version: "1.0.1" }])),
  ],
  [
    "divergent rawr-hq plugin versions across scopes in one client",
    () => (world.claude = rawrClaudeEntries([{ version: "1.0.0" }, { version: "1.0.1" }])),
  ],
  [
    "Claude holding duplicate identical rawr-hq registrations",
    () => (world.claude = rawrClaudeEntries([{}, {}])),
  ],
  [
    "Codex holding duplicate identical rawr-hq registrations",
    () => (world.codex = rawrCodexEntries([{}, {}])),
  ],
  ["a disabled rawr-hq plugin", () => (world.claude = rawrClaudeEntries([{ enabled: false }]))],
  [
    "an unversioned unknown rawr-hq entry",
    () => {
      world.claude = rawrClaudeEntries([{ version: "unknown" }]);
      world.codex = null;
    },
  ],
  [
    "an unversioned local Codex rawr-hq entry",
    () => {
      world.claude = null;
      world.codex = rawrCodexEntries([{ version: "local" }]);
    },
  ],
  [
    "a foreign marketplace entry beside rawr-hq",
    () => {
      world.claude = rawrClaudeEntries([{}, { id: "agent-bus@other" }]);
      world.codex = rawrCodexEntries([
        {},
        { pluginId: "agent-bus@other", marketplaceName: "other" },
      ]);
    },
  ],
  [
    "only a foreign marketplace owning agent-bus",
    () => {
      world.claude = rawrClaudeEntries([{ id: "agent-bus@other" }]);
      world.codex = rawrCodexEntries([{ pluginId: "agent-bus@other", marketplaceName: "other" }]);
    },
  ],
  [
    "an absent standalone marketplace when both clients are excluded without --marketplace none",
    () => {
      world.claude = null;
      world.codex = null;
    },
  ],
  ["a stopped serve under rawr-hq plugins", () => (world.serve = "stopped")],
  [
    "a launcher bound to source under rawr-hq plugins",
    () =>
      writeFileSync(
        paths().launcher,
        "#!/bin/sh\n# agent-bus managed runtime launcher v1\nexec '/opt/bun' --no-env-file '/repo/src/bin.ts' \"$@\"\n"
      ),
  ],
];

for (const [name, change] of rawrDisagreements)
  test(`rawr-hq mode does not agree with ${name}`, () => {
    rmSync(paths().marketplace, { recursive: true, force: true });
    world.claude = rawrClaudeEntries([{}]);
    world.codex = rawrCodexEntries([{}]);
    change();
    expect(report().agree).toBe(false);
  });

test("standalone agreement works under a custom AGENT_BUS_RELEASES directory", () => {
  const customR = join(root, "custom-store", ID);
  writeRuntime(customR);
  writeFileSync(paths().launcher, releaseLauncher(customR, bun));
  rmSync(join(paths().marketplace, "plugin"));
  symlinkSync(join(customR, "plugin"), join(paths().marketplace, "plugin"));
  rmSync(paths().viewerPlist);
  world.viewer = "absent";
  world.serveCommand = `${bun} --no-env-file --config=${customR}/app/bunfig.toml ${customR}/app/cli.js serve`;
  world.claude = claudeList(ID);
  world.codex = codexList(ID);

  expect(report()).toMatchObject({
    launcher: "release",
    launcherRelease: ID,
    marketplace: "release",
    pluginRelease: ID,
    viewer: "absent",
    agree: true,
  });

  // A same-id plugin under a different custom parent directory does not agree.
  rmSync(join(paths().marketplace, "plugin"));
  symlinkSync(join(root, "other-store", ID, "plugin"), join(paths().marketplace, "plugin"));
  expect(report()).toMatchObject({
    marketplace: "foreign",
    pluginRelease: null,
    agree: false,
  });
});

test("marketplaceDir and status reject relative, root, dot, non-canonical and symlinked marketplace paths", () => {
  expect(marketplaceDir("none", "/default/marketplace")).toBeNull();
  expect(marketplaceDir(undefined, "/default/marketplace")).toBe("/default/marketplace");
  expect(marketplaceDir("/custom/marketplace///", "/default/marketplace")).toBe(
    "/custom/marketplace"
  );
  expect(() => marketplaceDir("non", "/default/marketplace")).toThrow("absolute path or none");
  for (const invalid of [
    "/",
    "/.",
    "/custom/marketplace/.",
    "/custom/marketplace/..",
    "/custom/symlink/../marketplace",
    "/custom//marketplace",
  ])
    expect(() => marketplaceDir(invalid, "/default/marketplace")).toThrow(
      "marketplace directory or none"
    );
  expect(() => main(["status", "--marketplace", "non"], { launchd })).toThrow(
    "absolute path or none"
  );

  // A dangling symlink at `marketplace`, even with a trailing slash, is `foreign`, never `absent`.
  rmSync(paths().marketplace, { recursive: true, force: true });
  symlinkSync(join(root, "missing-target"), paths().marketplace);
  world.claude = rawrClaudeEntries([{}]);
  world.codex = rawrCodexEntries([{}]);
  for (const candidate of [paths().marketplace, `${paths().marketplace}/`])
    expect(
      status({
        ...paths(),
        marketplace: candidate,
        label: SERVE,
        viewerLabel: VIEWER,
        clients,
        launchd,
        processOf,
      })
    ).toMatchObject({ marketplace: "foreign", pluginRelease: null, agree: false });

  // A symlinked marketplace directory to a real directory holding `plugin -> R/plugin` is also `foreign`.
  rmSync(paths().marketplace, { force: true });
  const realElsewhere = join(root, "real-marketplace");
  mkdirSync(realElsewhere, { recursive: true });
  symlinkSync(join(R, "plugin"), join(realElsewhere, "plugin"));
  symlinkSync(realElsewhere, paths().marketplace);
  world.claude = claudeList(ID);
  world.codex = codexList(ID);
  for (const candidate of [paths().marketplace, `${paths().marketplace}/`])
    expect(
      status({
        ...paths(),
        marketplace: candidate,
        label: SERVE,
        viewerLabel: VIEWER,
        clients,
        launchd,
        processOf,
      })
    ).toMatchObject({ marketplace: "foreign", pluginRelease: null, agree: false });

  // A `plugin` link with a trailing slash in its target reports `foreign`, not `release`.
  rmSync(paths().marketplace, { force: true });
  mkdirSync(paths().marketplace, { recursive: true });
  symlinkSync(`${join(R, "plugin")}/`, join(paths().marketplace, "plugin"));
  expect(report()).toMatchObject({ marketplace: "foreign", pluginRelease: null, agree: false });

  // Duplicate marketplaces and half-retired directories expose diagnostic fields directly.
  rmSync(join(paths().marketplace, "plugin"), { force: true });
  world.claude = rawrClaudeEntries([{ version: ID }, { id: "agent-bus@other", version: ID }]);
  world.codex = rawrCodexEntries([
    { version: ID },
    { pluginId: "agent-bus@other", marketplaceName: "other", version: ID },
  ]);
  expect(report()).toMatchObject({
    marketplace: "foreign",
    claudePlugin: {
      state: "installed",
      marketplaces: ["other", "rawr-hq"],
      versions: [ID, ID],
      enabled: true,
    },
    codexPlugin: {
      state: "installed",
      marketplaces: ["other", "rawr-hq"],
      versions: [ID, ID],
      enabled: true,
    },
    agree: false,
  });

  // Reset to clean rawr-hq clients so `agree: false` below comes solely from `marketplace: "unknown"`.
  rmSync(paths().marketplace, { recursive: true, force: true });
  world.claude = rawrClaudeEntries([{}]);
  world.codex = rawrCodexEntries([{}]);
  const deepTarget = join(root, "nested/sub");
  mkdirSync(deepTarget, { recursive: true });
  symlinkSync(deepTarget, join(root, "hop"));
  for (const invalid of [
    "relative/marketplace",
    "/",
    `${paths().marketplace}/.`,
    `${join(root, "hop")}/../marketplace`,
    `${root}//data/marketplace`,
  ])
    expect(
      status({
        ...paths(),
        marketplace: invalid,
        label: SERVE,
        viewerLabel: VIEWER,
        clients,
        launchd,
        processOf,
      })
    ).toMatchObject({ marketplace: "unknown", agree: false });
});

test("malformed or config-residue client entries are reported unknown, while non-agent-bus uninstalled entries are ignored", () => {
  expect(
    clientPlugin(
      () => ({ status: 0, stdout: JSON.stringify([{ pluginId: "wrong-schema" }]) }),
      "claude"
    )
  ).toEqual({ state: "unknown" });
  expect(
    clientPlugin(
      () => ({
        status: 0,
        stdout: JSON.stringify([
          { id: "other@rawr-hq", name: "agent-bus", version: "1.0.0", enabled: true },
        ]),
      }),
      "claude"
    )
  ).toEqual({ state: "unknown" });
  expect(
    clientPlugin(
      () => ({
        status: 0,
        stdout: JSON.stringify([{ id: "agent-bus@rawr-hq", version: " 1.0.0 ", enabled: true }]),
      }),
      "claude"
    )
  ).toEqual({ state: "unknown" });
  expect(
    clientPlugin(
      () => ({
        status: 0,
        stdout: JSON.stringify({
          installed: [
            {
              pluginId: "agent-bus@rawr-hq",
              marketplaceName: "agent-bus",
              version: "1.0.0",
              enabled: true,
            },
          ],
        }),
      }),
      "codex"
    )
  ).toEqual({ state: "unknown" });
  // A single otherwise-valid `agent-bus@rawr-hq` entry with `installed: false` reports `unknown`.
  expect(
    clientPlugin(
      () => ({
        status: 0,
        stdout: JSON.stringify({
          installed: [
            {
              pluginId: "dev@rawr-hq",
              name: "dev",
              marketplaceName: "rawr-hq",
              version: "1.0.0",
              installed: true,
              enabled: true,
            },
            {
              pluginId: "agent-bus@rawr-hq",
              name: "agent-bus",
              marketplaceName: "rawr-hq",
              version: "1.0.0",
              installed: false,
              enabled: true,
            },
          ],
        }),
      }),
      "codex"
    )
  ).toEqual({ state: "unknown" });
  // Unrelated uninstalled plugins in Codex do not block a clean `agent-bus@rawr-hq` install.
  expect(
    clientPlugin(
      () => ({
        status: 0,
        stdout: JSON.stringify({
          installed: [
            {
              pluginId: "other@rawr-hq",
              name: "other",
              marketplaceName: "rawr-hq",
              version: null,
              installed: false,
              enabled: true,
            },
            {
              pluginId: "agent-bus@rawr-hq",
              name: "agent-bus",
              marketplaceName: "rawr-hq",
              version: "1.0.0",
              installed: true,
              enabled: true,
            },
          ],
        }),
      }),
      "codex"
    )
  ).toEqual({
    state: "installed",
    marketplaces: ["rawr-hq"],
    versions: ["1.0.0"],
    enabled: true,
  });
});
