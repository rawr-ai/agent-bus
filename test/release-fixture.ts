/**
 * A small, real release for tests: the actual plugin tree, the real release
 * tool and installer, a stand-in CLI and an external Bun pin, sealed by the release
 * tool itself. Building the real CLI bundle is the job of `qualify:release`,
 * not of every test.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bundle, fileSha256, seal } from "../scripts/release.ts";

const repo = resolve(import.meta.dir, "..");

/** Read the small authored tree as bytes. On macOS, cloning from the checkout can stall. */
export function copyReleaseSource(source: string, destination: string, omit?: string) {
  if (source === omit) return;
  const stat = lstatSync(source);
  if (stat.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(source)) {
      copyReleaseSource(join(source, name), join(destination, name), omit);
    }
    return;
  }
  if (!stat.isFile()) throw new Error(`Unexpected release source: ${source}`);
  writeFileSync(destination, readFileSync(source), { mode: stat.mode & 0o777 });
}

/** Bundle the real tool once, only for tests that need a sealed release. */
let tool: Buffer | undefined;
function releaseTool() {
  if (tool) return tool;
  const scratch = mkdtempSync(join(tmpdir(), "agent-bus-release-tool-"));
  try {
    const outfile = join(scratch, "release.js");
    bundle({ src: repo, entry: "scripts/release.ts", outfile, bun: process.execPath });
    tool = readFileSync(outfile);
    return tool;
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

/** A Bun "executable" that runs the test's own Bun, optionally marked with an identity. */
export function bunWrapper(path: string, identity?: string) {
  const mark = identity === undefined ? "" : `export BINDING_RUNTIME=${identity}\n`;
  writeFileSync(path, `#!/bin/sh\n${mark}exec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  return path;
}

/** The stand-in CLI: reports the release as `--version`, otherwise echoes how it was run. */
const cli = (id: string, station = false) => `const args = process.argv.slice(2);
if (args[0] === "--version") console.log(${JSON.stringify(`agent-bus v${id}`)});
else if (${station} && args[0] === "--help") console.log("serve verify-station-binding claude-wake compact-context");
else if (${station} && args[0] === "verify-station-binding") process.exit(await Bun.file(process.env.AGENT_BUS_DIR + "/refuse-station").exists() ? 1 : 0);
else if (!${station} && args[0] === "verify-serve-binding") console.log("serve-binding-v1");
else console.log(JSON.stringify({ ${station ? "role:'station'," : ""} runtime: process.env.BINDING_RUNTIME ?? null, runtimePath: process.env.BINDING_RUNTIME_PATH, args, dotenv: process.env.BINDING_DOTENV ?? null, release: ${JSON.stringify(id)} }));
`;

export function fakeRelease(
  releases: string,
  id: string,
  bun: string,
  options: { station?: boolean } = {}
) {
  const stage = join(releases, `.tmp-${id}`);
  mkdirSync(join(stage, "app/dist/viewer/public"), { recursive: true });
  writeFileSync(join(stage, "app/cli.js"), cli(id));
  if (options.station) writeFileSync(join(stage, "app/station.js"), cli(id, true));
  writeFileSync(join(stage, "app/release.js"), releaseTool());
  writeFileSync(
    join(stage, "app/install-launch-agents.sh"),
    readFileSync(join(repo, "scripts/install-launch-agents.sh"))
  );
  writeFileSync(join(stage, "app/bunfig.toml"), "");
  writeFileSync(join(stage, "app/dist/viewer/main.js"), "console.log('viewer');\n");
  writeFileSync(join(stage, "app/dist/viewer/public/manifest.json"), "[]\n");
  copyReleaseSource(join(repo, "plugin"), join(stage, "plugin"));
  for (const client of [".claude-plugin", ".codex-plugin"]) {
    const path = join(stage, "plugin", client, "plugin.json");
    const plugin = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, `${JSON.stringify({ ...plugin, version: id }, null, 2)}\n`);
  }
  const digest = seal(stage, {
    id,
    version: "0.0.0",
    commit: "0".repeat(40),
    tree: "1".repeat(40),
    lock: "2".repeat(64),
    bun,
    bunVersion: Bun.version,
  });
  const dir = join(releases, id);
  renameSync(stage, dir);
  return { dir, digest, bun };
}

/** Makes a sealed path writable for a deliberate mutation, then restores its mode. */
export function mutate(path: string, mode: number, change: () => void) {
  chmodSync(path, 0o755);
  try {
    change();
  } finally {
    chmodSync(path, mode);
  }
}

type ManifestEdit = (manifest: {
  files: Array<Record<string, string>>;
  [key: string]: unknown;
}) => void;

/** Rewrites a release's manifest consistently, as a tamperer would, and returns its new digest. */
export function reseal(dir: string, edit: ManifestEdit) {
  const path = join(dir, "manifest.json");
  mutate(dir, 0o555, () =>
    mutate(path, 0o444, () => {
      const manifest = JSON.parse(readFileSync(path, "utf8"));
      edit(manifest);
      writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    })
  );
  return fileSha256(path);
}

/** Replaces one sealed file's bytes and records its new hash, as a tamperer would. */
export function replaceSealed(dir: string, path: string, content: string, mode = 0o444) {
  const file = join(dir, path);
  mutate(join(file, ".."), 0o555, () => mutate(file, mode, () => writeFileSync(file, content)));
  return reseal(dir, (manifest) => {
    for (const entry of manifest.files) if (entry.path === path) entry.sha256 = fileSha256(file);
  });
}
