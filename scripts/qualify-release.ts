/**
 * Qualifies the release build of the current commit (docs/frames/release-packaging.md).
 * Never cached: it builds twice from the commit and runs the result.
 *
 * - Reproducible: two builds of one commit seal the same manifest digest.
 * - Lockfile, not worktree: a marker patched into the installed dependency of a
 *   disposable clone reaches a bundle of that clone (positive control) but not the
 *   release built from it. This checkout is only read: its installed dependency
 *   and status are the same afterwards.
 * - Both releases pin the external Bun used to build them and omit its binary.
 *   The relocated writer, station and viewer run with that same executable.
 * - Self-contained: no bundle loads a module from outside itself, and no file
 *   names the build root, this checkout or the home directory.
 * - Native-only: the production install needs no private-host archive; neither
 *   release contains its package, metadata, entry or dependency files.
 * - Relocatable: a copy elsewhere, with the original gone, verifies against the
 *   original digest and reports its id under an empty environment from a decoy
 *   directory; the relocated viewer reads the same ledger through that writer,
 *   serves every asset byte for byte after the writer stops, and exits on stop.
 * - Isolated from the caller: a bunfig.toml whose preload a bare release run
 *   would load (positive control) does not reach a run through the launcher.
 *
 * Prints identities and booleans only. Exits non-zero when any check fails.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ViewerClient } from "@agent-bus/viewer-contract/rpc";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { freshLedger, stopFlureeServer } from "../test/fluree-server.ts";
import { createFixtureLedger, fixtureAttach } from "../test/serve-binding-fixture.ts";
import { sourceIsolated, sourceIsolationRefusesRead } from "../test/source-isolation.ts";
import { spawnSupervised } from "../test/supervised.ts";
import { modernHttp } from "./private-modern-http.ts";
import {
  build,
  bundle,
  externalImports,
  fileSha256,
  type Manifest,
  RELEASE_BUNFIG,
  releaseLauncher,
  removeOwned,
  sha256,
  sourceEntry,
  verify,
} from "./release.ts";
import { authoredSkill, verifySkillWire } from "./skill-wire.ts";

const repo = resolve(import.meta.dir, "..");
const bun = realpathSync(process.execPath);
const checks: Record<string, boolean> = {};
const facts: Record<string, string | boolean> = {};
const check = (name: string, ok: boolean) => {
  checks[name] = ok;
};

const freePort = () => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const { port } = probe;
  probe.stop(true);
  return port;
};

function filesUnder(root: string, at = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, at), { withFileTypes: true })) {
    const path = at === "" ? entry.name : `${at}/${entry.name}`;
    if (entry.isDirectory()) found.push(...filesUnder(root, path));
    else found.push(path);
  }
  return found.sort();
}

/** Runs a command to completion, or throws naming what it was for. */
function must(args: string[], what: string, cwd: string, env: Record<string, string>) {
  const result = spawnSync(args[0]!, args.slice(1), { cwd, env, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${what} failed`);
  return result.stdout;
}

/**
 * Replaces one installed dependency file with a marked copy by rename, never in place:
 * the installed file may share its inode or clone with Bun's cache.
 */
function markInstalled(path: string, marker: string) {
  const marked = `${path}.qualify-marked`;
  writeFileSync(
    marked,
    `${readFileSync(path, "utf8")}\n;globalThis.__agentBusQualify=${JSON.stringify(marker)};\n`
  );
  renameSync(marked, path);
}

const gitStatus = () =>
  spawnSync("git", ["-C", repo, "status", "--porcelain", "--untracked-files=all"], {
    encoding: "utf8",
  }).stdout;

const commit = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], {
  encoding: "utf8",
}).stdout.trim();
const dirty = spawnSync("git", ["-C", repo, "status", "--porcelain", "--untracked-files=no"], {
  encoding: "utf8",
}).stdout.trim();
facts.commit = commit;
facts.worktreeClean = dirty === "";

// This checkout is only read; these are compared once the qualifier is done.
const realInstalled = join(repo, "services/bus/node_modules/sparqljs/sparql.js");
const realBefore = {
  sha256: fileSha256(realInstalled),
  mtimeMs: statSync(realInstalled).mtimeMs,
  status: gitStatus(),
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-bus-qualify-release-")));
let viewer: ReturnType<typeof spawnSupervised<"ignore", "ignore">> | null = null;
let viewerBase: string | null = null;
let releaseServer: ReturnType<typeof spawnSupervised<"ignore", "ignore">> | null = null;
try {
  // 1. A disposable clone of the commit, with its own frozen install, whose installed
  //    sparqljs carries a marker. Build A from that clone.
  const clone = join(root, "clone");
  const cloneEnv = { HOME: join(root, "clone-home"), PATH: `${dirname(bun)}:/usr/bin:/bin` };
  mkdirSync(cloneEnv.HOME);
  must(
    ["git", "clone", "--quiet", "--local", "--no-checkout", repo, clone],
    "cloning",
    root,
    cloneEnv
  );
  must(
    ["git", "-C", clone, "checkout", "--quiet", "--detach", commit],
    "checking out",
    root,
    cloneEnv
  );
  const privateArchive = "dist/private-artifacts/mcp-openapi-2.2.0-rc.2.tgz";
  check("cloneHasNoPrivateArchive", !existsSync(join(clone, privateArchive)));
  must(
    [bun, "install", "--production", "--frozen-lockfile", "--ignore-scripts"],
    "the clone's frozen install",
    clone,
    { ...cloneEnv, HOME: homedir() }
  );
  check("cloneHasNoPrivateHost", !existsSync(join(clone, "node_modules/mcp-openapi")));
  const marker = `agent-bus-qualify-${crypto.randomUUID()}`;
  markInstalled(join(clone, "services/bus/node_modules/sparqljs/sparql.js"), marker);
  const probe = join(root, "clone-bundle.js");
  bundle({ src: clone, entry: sourceEntry(clone), outfile: probe, bun });
  check("patchedCloneBundleCarriesMarker", readFileSync(probe, "utf8").includes(marker));
  const a = build({ repo: clone, commit, bun, out: join(root, "out-a") });
  check(
    "releaseIgnoresWorktreeDependencies",
    !readFileSync(join(a.dir, "app/cli.js"), "utf8").includes(marker)
  );

  // 2. Build B from the same commit, unpatched: the same seal.
  const b = build({ repo, commit, bun, out: join(root, "out-b") });
  facts.id = a.id;
  facts.manifestSha256 = a.manifestSha256;
  check("twoBuildsSealOneDigest", a.id === b.id && a.manifestSha256 === b.manifestSha256);
  check(
    "bothBuildsVerify",
    verify(a.dir, { expect: a.manifestSha256, bun }).ok &&
      verify(b.dir, { expect: b.manifestSha256, bun }).ok
  );

  // The private peer is a separate review artifact, not a native release dependency or payload.
  const privateMarkers = [
    "mcp-openapi",
    // The peer and its providers can be emitted without the optional host or Events.
    "private.http",
    "bus.forwarding.loopback",
    "bus.identity.clerk",
    "bus.watches.sqlite",
    "agent-bus-hosted-peer",
    "agent-bus/hosted-peer/session/v1",
    "agent-bus-private-peer-review-v1",
    "agent-bus-private-peer-review-v2",
    "agent-bus-private-peer-source-v1",
    "agent-bus-mail-wake-v1",
    "c8a868cdd84a5026a572dad95f6fa335d0fd09d52304f77f7526bba485045247",
    "c076ea2a9d1396bc45cd5b5d2c767268991bc41ba12392eb78b30a409c381b91",
    "72962e508686badfb36358b43b3bc14bc87721364c20c4a505ed88e2faa3ec73",
    "ea4cf91888e84422a3216b5d549f40cb5c918e55e25da3699dc8241e521bc69a",
    "7a0c88e1a3b61ccd06a303ad7fad5d395117b76eb3d87a45aa4d619ff30ae0c2",
    "7f62c9aa60b97ed1e6eae3bdb2aaafba38c87234cbae04b10cb0e9f615d3c236",
    "a89ea13eea6eea52950ffedfdf381672f8aa69448185cfdc474f337431de574a",
    "d262e777cac0ee6bf7cf6d5f22719c87c6713396de0cdaee8be878da1c4244a2",
    "e26644a170ea32a4ce7b97a0105a5c93bab43f7dc1145cd9aaf96c7181dfba77",
    "12cc12d7df1441b2926c4664a60376afa9fdaf2738ea90e91b7585d703d9c3cf",
    "440a54c91fd51ca1f60363c1d4015c476606baa32f3bb733b7760babc3227eac",
    "0d34d216281d75e8504563739757984e0100fffbf7e7719fe6035ddfd6b91fd4",
    "90ccdbcb371e2bba7100db946adbd1ff6f8153d4642df1f75d719a6ad95bf40d",
    "fb62ff0dd1be0e83acdb87f23d3a4c5e2482655b2ae83f38919d4256612a8417",
  ];
  const privatePath = (path: string) =>
    path
      .split("/")
      .some(
        (part) =>
          [
            "node_modules",
            "private-artifacts",
            "package.json",
            "package-lock.json",
            "bun.lock",
            "bun.lockb",
            "yarn.lock",
            "mcp-host.mjs",
            "release-manifest.json",
          ].includes(part) ||
          part.includes("mcp-openapi") ||
          part.endsWith(".tgz")
      );
  for (const [label, built] of [
    ["A", a],
    ["B", b],
  ] as const) {
    const inventory = filesUnder(built.dir);
    const authored = authoredSkill(clone);
    const packagedSkill = join(built.dir, "plugin/skills/agent-bus");
    check(
      `pluginSkillMatchesAuthored:${label}`,
      JSON.stringify(filesUnder(packagedSkill)) === JSON.stringify(Object.keys(authored).sort()) &&
        Object.entries(authored).every(([relative, contents]) =>
          readFileSync(join(packagedSkill, relative)).equals(Buffer.from(contents, "utf8"))
        )
    );
    const manifest = JSON.parse(readFileSync(join(built.dir, "manifest.json"), "utf8")) as Manifest;
    check(`noBundledBun:${label}`, !inventory.includes("runtime/bun"));
    check(
      `pinsBuilderBun:${label}`,
      manifest.bun.version === Bun.version && manifest.bun.sha256 === fileSha256(bun)
    );
    check(
      `noPrivatePathsInManifest:${label}`,
      manifest.files.every(({ path }) => !privatePath(path))
    );
    check(
      `noPrivatePathsInInventory:${label}`,
      inventory.every((path) => !privatePath(path))
    );
    check(
      `noPrivateHostMetadata:${label}`,
      inventory.every((path) => {
        const body = readFileSync(join(built.dir, path), "latin1");
        return privateMarkers.every((marker) => !body.includes(marker));
      })
    );
  }

  // 3. Static scans of what a release runs and ships.
  for (const bundled of [
    "app/cli.js",
    "app/station.js",
    "app/release.js",
    "app/dist/viewer/main.js",
  ])
    check(
      `noExternalImports:${bundled}`,
      externalImports(readFileSync(join(a.dir, bundled), "utf8")).length === 0
    );
  const forbidden = [repo, homedir(), realpathSync(tmpdir()), root].filter(
    (path) => path.length > 1
  );
  const leaks = filesUnder(a.dir).filter((path) => {
    const text = readFileSync(join(a.dir, path), "latin1");
    return forbidden.some((needle) => text.includes(needle));
  });
  check("namesNoBuildCheckoutOrHomePath", leaks.length === 0);
  if (leaks.length > 0) facts.leakingFiles = leaks.join(",");

  // 4. Relocate A by an operator's copy, then remove every original.
  const moved = join(root, "elsewhere/releases");
  mkdirSync(moved, { recursive: true });
  check("copied", spawnSync("/bin/cp", ["-Rp", a.dir, moved]).status === 0);
  removeOwned(join(root, "out-a"));
  removeOwned(join(root, "out-b"));
  const rel = join(moved, a.id);
  // Station selection requires both entries and checks their embedded identities.
  check("relocatedVerifies", verify(rel, { expect: a.manifestSha256, bun, role: "station" }).ok);

  // A decoy caller directory: a dotenv, and a bunfig that preloads a marker writer.
  const decoy = join(root, "decoy");
  const home = join(root, "home");
  mkdirSync(decoy);
  mkdirSync(home);
  const preloadMark = join(root, "bunfig-preloaded");
  writeFileSync(join(decoy, ".env"), "AGENT_BUS_RELEASE_PROBE=dotenv\n");
  writeFileSync(join(decoy, "bunfig.toml"), 'preload = ["./preload.js"]\n');
  writeFileSync(
    join(decoy, "preload.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(preloadMark)}, "1");\n`
  );
  const empty = { HOME: home, PATH: "/usr/bin:/bin" };
  const runIn = (args: string[]) =>
    spawnSync(args[0]!, args.slice(1), {
      cwd: decoy,
      env: empty,
      encoding: "utf8",
      timeout: 20_000,
    });

  // Control: without an explicit config, the pinned Bun loads the decoy's preload.
  runIn([bun, "--no-env-file", join(rel, "app/cli.js"), "--version"]);
  check("bareRunLoadsCallerBunfig", existsSync(preloadMark));
  if (existsSync(preloadMark)) unlinkSync(preloadMark);

  // The launcher activation writes for this release, run from the decoy.
  const launcher = join(root, "agent-bus");
  writeFileSync(launcher, releaseLauncher(rel, bun), { mode: 0o755 });
  const version = runIn([launcher, "--version"]);
  check(
    "relocatedLauncherReportsItsId",
    version.status === 0 && version.stdout.trim() === `agent-bus v${a.id}`
  );
  check("launcherIgnoresCallerBunfig", !existsSync(preloadMark));

  const station = join(root, "agent-bus-station");
  writeFileSync(station, releaseLauncher(rel, bun, "station"), { mode: 0o755 });
  const stationVersion = runIn([station, "--version"]);
  const stationHelp = runIn([station, "--help"]);
  check(
    "relocatedStationLauncherSelectsParticipantCommands",
    stationVersion.status === 0 &&
      stationVersion.stdout.trim() === `agent-bus v${a.id}` &&
      stationHelp.status === 0 &&
      /^\s+verify-station-binding\b/m.test(stationHelp.stdout) &&
      !/^\s+(initialize-installation|prepare-station|claim-station|bind-existing-ledger|verify-serve-binding)\b/m.test(
        stationHelp.stdout
      ) &&
      !existsSync(preloadMark)
  );

  // The retired commands must not be registered by the sealed successor.
  const commands = runIn([launcher, "--help"]);
  check(
    "relocatedCliExposesBindingNotMigrationCommands",
    commands.status === 0 &&
      /^\s+verify-serve-binding\b/m.test(commands.stdout) &&
      !/^\s+(cursors|mailbox-source|mailbox-import|mailbox-transition|serve-admission-capability)\b/m.test(
        commands.stdout
      )
  );

  // A first install or upgrade initializes the identity a release's serve routes delivery by,
  // from the release alone: created once, private, never printed, and kept by a rerun.
  const state = join(root, "state");
  const identity = join(state, "installation-id");
  const initialize = () =>
    spawnSync(launcher, ["initialize-installation"], {
      cwd: decoy,
      env: { ...empty, AGENT_BUS_DIR: state },
      encoding: "utf8",
      timeout: 20_000,
    });
  const first = initialize();
  const created = existsSync(identity) ? readFileSync(identity, "utf8") : "";
  const rerun = initialize();
  check(
    "relocatedLauncherInitializesInstallation",
    first.status === 0 &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\n$/.test(created) &&
      (statSync(identity).mode & 0o777) === 0o600 &&
      !`${first.stdout}${first.stderr}`.includes(created.trim()) &&
      rerun.status === 0 &&
      readFileSync(identity, "utf8") === created
  );

  // 5. Serve the actual relocated sealed CLI, with its build tree unavailable.
  const ledger = await freshLedger("release-skill");
  const pin = await createFixtureLedger(ledger);
  writeFileSync(
    join(state, "config.json"),
    JSON.stringify({ fluree: { url: ledger.url, ledger: ledger.ledger } })
  );
  writeFileSync(join(state, "fluree-token"), `${ledger.token}\n`, { mode: 0o600 });
  const withState = (args: string[]) =>
    spawnSync(launcher, args, {
      cwd: decoy,
      env: { ...empty, AGENT_BUS_DIR: state },
      encoding: "utf8",
      timeout: 20_000,
    });
  check("relocatedVerifierRefusesIdentityOnly", withState(["verify-serve-binding"]).status !== 0);
  check("relocatedCliAttachesApprovedPin", withState(fixtureAttach(created, pin)).status === 0);
  const bound = withState(["verify-serve-binding"]);
  check(
    "relocatedVerifierChecksBoundStore",
    bound.status === 0 && bound.stdout === "serve-binding-v1\n"
  );
  const deniedSources = [clone, join(rel, "plugin")];
  const deniedClientPaths = [...deniedSources, state];
  if (process.platform === "darwin") {
    check(
      "relocatedClientStateDenied",
      sourceIsolationRefusesRead(repo, deniedClientPaths, [identity])
    );
    check(
      "relocatedSkillSourceDenied",
      sourceIsolationRefusesRead(repo, deniedSources, [
        join(clone, "packages/protocol/src/guidance.ts"),
        join(rel, "plugin/skills/agent-bus/SKILL.md"),
      ])
    );
    if (!checks.relocatedSkillSourceDenied) throw new Error("Source-isolation control failed.");
  }
  facts.skillSourceIsolation = process.platform === "darwin" ? "verified" : "not established";
  const serverPort = freePort();
  releaseServer = spawnSupervised(
    sourceIsolated(
      [
        bun,
        "--no-env-file",
        "--no-install",
        `--config=${join(rel, RELEASE_BUNFIG)}`,
        join(rel, "app/cli.js"),
        "serve",
        "--codex",
        "/usr/bin/false",
      ],
      repo,
      deniedSources
    ),
    {
      cwd: decoy,
      env: { ...empty, AGENT_BUS_DIR: state, AGENT_BUS_PORT: String(serverPort) },
      stdout: "ignore",
      stderr: "ignore",
    }
  );
  let healthy = false;
  for (let attempt = 0; attempt < 100 && !healthy; attempt++) {
    healthy = await fetch(`http://127.0.0.1:${serverPort}/health`).then(
      (response) => response.ok,
      () => false
    );
    if (!healthy) await Bun.sleep(100);
  }
  if (!healthy) throw new Error("Relocated release serve did not become healthy.");
  await verifySkillWire(
    modernHttp(
      `http://127.0.0.1:${serverPort}/mcp`,
      "release-skill-qualifier",
      {},
      { name: "agent-bus", version: a.id }
    ),
    authoredSkill(clone)
  );
  check("relocatedReleaseServesAuthoredSkill", true);
  check("relocatedServerIgnoresCallerBunfig", !existsSync(preloadMark));
  // Exercise the command graph from the frozen export, with no checkout
  // access and no installation or ledger configuration for the caller.
  const noStore = join(root, "participant-no-store");
  for (const [name, executable] of [
    ["relocatedParticipantReadsPinnedCut", launcher],
    ["relocatedStationCliReadsPinnedCut", station],
  ] as const) {
    const [clientExe, ...clientArgs] = sourceIsolated(
      [executable, "orient", "--t", String(pin.head)],
      repo,
      deniedClientPaths
    );
    const orientation = spawnSync(clientExe!, clientArgs, {
      cwd: decoy,
      env: { ...empty, AGENT_BUS_PORT: String(serverPort), AGENT_BUS_DIR: noStore },
      encoding: "utf8",
      timeout: 20_000,
    });
    const cut = orientation.status === 0 ? JSON.parse(orientation.stdout).cut : undefined;
    check(
      name,
      orientation.status === 0 &&
        orientation.stderr === "" &&
        cut?.head === pin.head &&
        cut?.incarnation === pin.incarnation &&
        !existsSync(noStore) &&
        !existsSync(preloadMark)
    );
  }

  // 6. The relocated viewer observes the fixture only through the relocated writer.
  const viewerPort = freePort();
  viewer = spawnSupervised(
    sourceIsolated(
      [
        bun,
        "--no-env-file",
        "--no-install",
        `--config=${join(rel, RELEASE_BUNFIG)}`,
        join(rel, "app/dist/viewer/main.js"),
      ],
      repo,
      deniedClientPaths
    ),
    {
      cwd: home,
      env: {
        ...empty,
        AGENT_BUS_VIEWER_PORT: String(viewerPort),
        AGENT_BUS_PORT: String(serverPort),
      },
      stdout: "ignore",
      stderr: "ignore",
    }
  );
  const base = `http://127.0.0.1:${viewerPort}`;
  viewerBase = base;
  let up = false;
  for (let attempt = 0; attempt < 100 && !up; attempt++) {
    up = await fetch(`${base}/`).then(
      async (response) => {
        await response.arrayBuffer();
        return response.ok;
      },
      () => false
    );
    if (!up) await Bun.sleep(100);
  }
  check("relocatedViewerServesRoot", up);
  if (!up) throw new Error("Relocated viewer did not become ready.");
  const client: ViewerClient = createORPCClient(new RPCLink({ origin: base, url: "/rpc" }));
  const roster = await client.peers({}, { signal: AbortSignal.timeout(15_000) });
  check(
    "relocatedViewerReadsWriterCut",
    roster.snapshot.ledger === pin.incarnation &&
      roster.snapshot.t === pin.head &&
      roster.complete === true &&
      roster.omitted === 0 &&
      roster.damaged === 0 &&
      roster.peers.length === 0
  );

  // Static assets remain available without an upstream.
  releaseServer.kill();
  await releaseServer.exited;
  releaseServer = null;
  const publicDir = join(rel, "app/dist/viewer/public");
  const manifest = JSON.parse(readFileSync(join(publicDir, "manifest.json"), "utf8")) as Array<{
    path: string;
    file: string;
  }>;
  let assetsEqual = manifest.length > 0;
  for (const entry of manifest) {
    const served = await fetch(`${base}${entry.path}`).then(
      async (response) => (response.ok ? new Uint8Array(await response.arrayBuffer()) : null),
      () => null
    );
    if (served === null || sha256(served) !== fileSha256(join(publicDir, entry.file)))
      assetsEqual = false;
  }
  facts.viewerAssets = String(manifest.length);
  check("relocatedViewerServesEveryAssetByteEqual", assetsEqual);
  check("releaseStillReadOnly", (statSync(join(rel, "app")).mode & 0o777) === 0o555);
} catch (error) {
  check("completed", false);
  // The first line only, with local paths named rather than printed.
  let message = error instanceof Error ? error.message.split("\n")[0]! : "unknown";
  for (const [path, name] of [
    [root, "<scratch>"],
    [repo, "<checkout>"],
    [homedir(), "<home>"],
  ] as const)
    message = message.replaceAll(path, name);
  facts.error = message;
} finally {
  if (releaseServer !== null) {
    releaseServer.kill();
    await releaseServer.exited;
  }
  await stopFlureeServer();
  if (viewer !== null) {
    viewer.kill();
    await viewer.exited;
    const answers = await fetch(`${viewerBase}/`).then(
      () => true,
      () => false
    );
    check("noViewerLeftAfterStop", !answers);
  }
  removeOwned(root);
}
check(
  "thisCheckoutUntouched",
  fileSha256(realInstalled) === realBefore.sha256 &&
    statSync(realInstalled).mtimeMs === realBefore.mtimeMs &&
    gitStatus() === realBefore.status
);

const ok = Object.values(checks).every(Boolean) && checks.completed !== false;
console.log(JSON.stringify({ ok, ...facts, checks }, null, 2));
process.exit(ok ? 0 : 1);
