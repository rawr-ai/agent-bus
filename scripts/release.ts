#!/usr/bin/env bun
/**
 * Builds, verifies and inspects versioned release directories
 * (docs/frames/release-packaging.md). Prints identities and booleans only,
 * never file contents.
 *
 *   release.ts build --bun /abs/bun --out /abs/releases [--commit REV]
 *   release.ts verify /abs/releases/<id> --expect <manifest sha256> [--bun /abs/approved-bun] [--role writer|station]
 *   release.ts plugin /abs/releases/<id> --expect <sha256> --marketplace /abs/dir
 *   release.ts viewer /abs/releases/<id> --expect <sha256> [--plist PATH] [--viewer-label LABEL]
 *   release.ts viewer-restore --from /abs/bindings/<record>.plist [--plist PATH]
 *     [--viewer-label LABEL]
 *     The viewer steps keep their records and any unfinished start in one directory:
 *     `bindings/` beside the release's `releases/`, and for a restore the record's own
 *     directory. `--bindings DIR` is accepted only when it names that same directory.
 *   release.ts status [--launcher PATH] [--marketplace DIR|none] [--label LABEL]
 *     [--viewer-label LABEL] [--plist PATH] [--bindings DIR]
 *     [--claude /abs/claude|none] [--codex /abs/codex|none]
 *     An unfinished viewer start counts wherever a step could have left it: beside the
 *     launcher's or the viewer's release, or in --bindings (default ~/.local/share/agent-bus/bindings).
 *     A client found neither by its flag nor on PATH is reported unknown and does not
 *     agree; `none` excludes it on purpose. Plugins agree either through the standalone
 *     release marketplace (`agent-bus@agent-bus` at the launcher's release) or through
 *     `rawr-hq` (`agent-bus@rawr-hq` enabled across inspected clients at one version, with
 *     the standalone marketplace directory absent or excluded as `none`).
 *
 * A built release carries this tool as app/release.js and the installer as
 * app/install-launch-agents.sh, so activating it needs no source checkout.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  posix,
  relative,
  resolve,
} from "node:path";

import { installedCodexRoot } from "@agent-bus/native/providers/codex/helper";

export const SCHEMA = "agent-bus-release-v1";
/**
 * Every run of release code names this sealed, empty Bun config. Without an
 * explicit one, Bun reads bunfig.toml from the caller's directory, and its
 * `preload` would run that directory's code inside the release.
 */
export const RELEASE_BUNFIG = "app/bunfig.toml";
const BUNFIG_TEXT =
  "# Empty on purpose: release runs name this file so that no caller's bunfig.toml applies.\n";
export const LAUNCHER_HEADER = "#!/bin/sh\n# agent-bus managed release launcher v3\nexec ";

/** The files every release must hold, beyond what its manifest lists. */
export const REQUIRED = [
  "app/cli.js",
  "app/release.js",
  "app/install-launch-agents.sh",
  "app/bunfig.toml",
  "app/dist/viewer/main.js",
  "app/dist/viewer/public/manifest.json",
  "plugin/.claude-plugin/plugin.json",
  "plugin/.codex-plugin/plugin.json",
] as const;

// The platform package includes executable helpers as well as non-executable resources.
const executable = (path: string, mode: number) =>
  path.startsWith("runtime/codex/") && (mode & 0o111) !== 0;
const FILE_MODE = 0o444;
const EXEC_MODE = 0o555;
const DIR_MODE = 0o555;

export type FileEntry = { readonly path: string; readonly sha256: string; readonly mode: string };
export type Manifest = {
  readonly schema: typeof SCHEMA;
  readonly id: string;
  readonly version: string;
  readonly commit: string;
  readonly tree: string;
  readonly lock: string;
  readonly codexVersion?: string;
  readonly bun: { readonly version: string; readonly sha256: string };
  readonly files: ReadonlyArray<FileEntry>;
};

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export const fileSha256 = (path: string) => sha256(readFileSync(path));
const octal = (mode: number) => `0${(mode & 0o7777).toString(8)}`;

/** A clean environment for running release code: nothing inherited but a fixed PATH and HOME. */
const cleanEnv = (home = tmpdir()) => ({
  HOME: home,
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  // Running release code to check it writes nothing, not even Bun's transpiler cache.
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
});

function run(
  args: ReadonlyArray<string>,
  options: { cwd?: string; env?: Record<string, string>; input?: string } = {}
) {
  const result = spawnSync(args[0]!, args.slice(1), {
    cwd: options.cwd ?? "/",
    env: options.env ?? cleanEnv(),
    input: options.input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function must(args: ReadonlyArray<string>, what: string, options?: Parameters<typeof run>[1]) {
  const result = run(args, options);
  if (result.status !== 0) throw new Error(`${what} failed (exit ${result.status})`);
  return result.stdout;
}

/** The hook subcommands a plugin manifest runs through the managed launcher. */
export function hookSubcommands(manifestJson: unknown): ReadonlyArray<string> {
  const found = new Set<string>();
  const visit = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value !== null && typeof value === "object")
      for (const [key, inner] of Object.entries(value)) {
        if (key === "command" && typeof inner === "string") {
          const match = /\/\.local\/bin\/agent-bus"\s+([a-z][a-z-]*)/.exec(inner);
          if (match) found.add(match[1]!);
        } else visit(inner);
      }
  };
  visit(manifestJson);
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// verify

export type Verdict = {
  readonly ok: boolean;
  /** The checked release directory: trailing separators removed, its parent's real path. */
  readonly root: string | null;
  readonly id: string | null;
  readonly manifestSha256: string | null;
  readonly problems: ReadonlyArray<string>;
};

/** Walks a release, returning every entry's kind; refuses anything but plain files and directories. */
function walk(root: string, problems: string[]): Map<string, { mode: number }> {
  const files = new Map<string, { mode: number }>();
  const visit = (relativePath: string) => {
    const path = relativePath === "" ? root : join(root, relativePath);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      if ((stat.mode & 0o7777) !== DIR_MODE)
        problems.push(`directory mode is not ${octal(DIR_MODE)}: ${relativePath || "."}`);
      for (const name of readdirSync(path).sort())
        visit(relativePath === "" ? name : posix.join(relativePath, name));
    } else if (stat.isFile()) {
      if (stat.nlink !== 1) problems.push(`file has other hard links: ${relativePath}`);
      files.set(relativePath, { mode: stat.mode & 0o7777 });
    } else {
      problems.push(`not a regular file or directory: ${relativePath}`);
    }
  };
  visit("");
  return files;
}

const safePath = (path: unknown): path is string =>
  typeof path === "string" &&
  path.length > 0 &&
  !isAbsolute(path) &&
  posix.normalize(path) === path &&
  !path.split("/").some((part) => part === ".." || part === "." || part === "");

/**
 * Checks a release directory against its manifest and an external anchor:
 * the manifest's own digest, recorded outside the release. Static checks come
 * first; release code runs only once they pass.
 */
export function verify(
  dir: string,
  options: {
    readonly expect: string;
    readonly role?: ReleaseRole | undefined;
    readonly bun?: string | undefined;
  }
): Verdict {
  const problems: string[] = [];
  let root: string | null = null;
  const done = (id: string | null, digest: string | null): Verdict => ({
    ok: problems.length === 0,
    root,
    id,
    manifestSha256: digest,
    problems,
  });
  if (!isAbsolute(dir)) problems.push("release path must be absolute");
  if (!/^[0-9a-f]{64}$/.test(options.expect)) problems.push("--expect must be a sha256 digest");
  if (problems.length > 0) return done(null, null);
  // One canonical root for checking and binding: no trailing separator (which would make
  // lstat follow a symlinked release), the parent by its real path, the release itself as is.
  const trimmed = dir.replace(/\/+$/, "");
  const name = basename(trimmed);
  if (trimmed === "" || name === "." || name === "..") {
    problems.push("release path does not name a release directory");
    return done(null, null);
  }
  try {
    root = join(realpathSync(dirname(trimmed)), name);
  } catch {
    problems.push("release directory does not exist");
    return done(null, null);
  }
  let top: ReturnType<typeof lstatSync>;
  try {
    top = lstatSync(root);
  } catch {
    problems.push("release directory does not exist");
    return done(null, null);
  }
  if (!top.isDirectory()) {
    problems.push("release path is not a real directory");
    return done(null, null);
  }
  const entries = walk(root, problems);
  const manifestEntry = entries.get("manifest.json");
  if (manifestEntry === undefined) {
    problems.push("manifest.json is missing");
    return done(null, null);
  }
  const manifestBytes = readFileSync(join(root, "manifest.json"));
  const digest = sha256(manifestBytes);
  if (digest !== options.expect) {
    problems.push("manifest digest does not match the expected anchor");
    return done(null, digest);
  }
  if (manifestEntry.mode !== FILE_MODE)
    problems.push(`manifest.json mode is not ${octal(FILE_MODE)}`);
  let manifest: Manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    problems.push("manifest.json is not JSON");
    return done(null, digest);
  }
  if (manifest.schema !== SCHEMA) problems.push("manifest schema is not recognised");
  const id = typeof manifest.id === "string" ? manifest.id : null;
  if (id === null || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(id))
    problems.push("manifest id is not valid");
  else if (basename(root) !== id) problems.push("directory name differs from the release id");
  if (!Array.isArray(manifest.files)) {
    problems.push("manifest has no file list");
    return done(id, digest);
  }
  const listed = new Map<string, FileEntry>();
  for (const entry of manifest.files) {
    if (!safePath(entry?.path) || entry.path === "manifest.json") {
      problems.push("manifest lists an unsafe path");
      continue;
    }
    if (listed.has(entry.path)) problems.push(`manifest lists a path twice: ${entry.path}`);
    listed.set(entry.path, entry);
  }
  const hasStation = listed.has("app/station.js");
  if (options.role === "station" && !hasStation)
    problems.push("required file not listed: app/station.js");
  for (const path of REQUIRED)
    if (!listed.has(path)) problems.push(`required file not listed: ${path}`);
  for (const path of entries.keys())
    if (path !== "manifest.json" && !listed.has(path)) problems.push(`unlisted file: ${path}`);
  for (const [path, entry] of listed) {
    const actual = entries.get(path);
    if (actual === undefined) {
      problems.push(`missing file: ${path}`);
      continue;
    }
    const expectedMode = executable(path, Number.parseInt(entry.mode, 8)) ? EXEC_MODE : FILE_MODE;
    if (entry.mode !== octal(expectedMode)) problems.push(`manifest mode is wrong: ${path}`);
    if (actual.mode !== expectedMode) problems.push(`file mode differs: ${path}`);
    if (fileSha256(join(root, path)) !== entry.sha256) problems.push(`content differs: ${path}`);
  }
  const packagedCodex = listed.get("runtime/codex/bin/codex");
  if (manifest.codexVersion !== undefined || packagedCodex !== undefined) {
    if (
      !/^\d+\.\d+\.\d+$/.test(manifest.codexVersion ?? "") ||
      packagedCodex?.mode !== octal(EXEC_MODE)
    )
      problems.push("manifest needs the stable Codex pin and an executable helper");
  }
  const selected = options.bun ?? process.execPath;
  if (!isAbsolute(selected)) problems.push("--bun must be absolute");
  else if (!existsSync(selected) || !lstatSync(realpathSync(selected)).isFile())
    problems.push("approved Bun does not exist or is not a file");
  else if (fileSha256(selected) !== manifest.bun?.sha256)
    problems.push("selected Bun differs from the manifest");
  if (problems.length > 0) return done(id, digest);

  const bun = realpathSync(selected);
  const cli = join(root, "app/cli.js");
  const bunVersion = run([bun, "--version"]);
  if (bunVersion.status !== 0 || bunVersion.stdout.trim() !== manifest.bun.version)
    problems.push("selected Bun does not report the manifest's Bun version");
  const config = `--config=${join(root, RELEASE_BUNFIG)}`;
  if (manifest.codexVersion !== undefined) {
    const helper = join(root, "runtime/codex/bin/codex");
    const selected = run([bun, "--no-env-file", config, cli, "codex-path"]);
    const version = run([helper, "--version"]);
    if (
      selected.status !== 0 ||
      selected.stdout.trim() !== helper ||
      version.status !== 0 ||
      version.stdout.trim() !== `codex-cli ${manifest.codexVersion}`
    )
      problems.push(
        "the installed CLI does not select the sealed Codex helper at the manifest version"
      );
  }
  const station = join(root, "app/station.js");
  if (hasStation) {
    const command = [bun, "--no-env-file", config, station];
    const version = run([...command, "--version"]);
    if (version.status !== 0 || version.stdout.trim() !== `agent-bus v${id}`)
      problems.push("app/station.js does not report this release");
    const help = run([...command, "--help"]);
    const names = new Set(help.stdout.split(/\s+/));
    if (
      help.status !== 0 ||
      !names.has("serve") ||
      !names.has("verify-station-binding") ||
      [
        "verify-serve-binding",
        "initialize-installation",
        "prepare-station",
        "claim-station",
        "bind-existing-ledger",
        "codex-path",
        "check-desktop-routes",
        "rex",
      ].some((name) => names.has(name))
    )
      problems.push("app/station.js does not expose the station command set");
  }
  const cliVersion = run([bun, "--no-env-file", config, cli, "--version"]);
  if (cliVersion.status !== 0 || cliVersion.stdout.trim() !== `agent-bus v${id}`)
    problems.push("app/cli.js does not report this release");
  for (const client of [".claude-plugin", ".codex-plugin"]) {
    const plugin = JSON.parse(readFileSync(join(root, "plugin", client, "plugin.json"), "utf8"));
    if (plugin.version !== id) problems.push(`plugin ${client} version is not the release id`);
    for (const sub of hookSubcommands(plugin)) {
      if (run([bun, "--no-env-file", config, cli, sub, "--help"]).status !== 0)
        problems.push(`hook subcommand missing from this release's CLI: ${sub}`);
      if (hasStation && run([bun, "--no-env-file", config, station, sub, "--help"]).status !== 0)
        problems.push(`hook subcommand missing from this release's station: ${sub}`);
    }
  }
  return done(id, digest);
}

// ---------------------------------------------------------------------------
// build

/** Copies `from` to `to`, keeping regular files and directories only. */
function copyTree(from: string, to: string) {
  cpSync(from, to, {
    recursive: true,
    dereference: false,
    filter: (source) => {
      const stat = lstatSync(source);
      if (stat.isSymbolicLink()) throw new Error(`refusing symlink in release input: ${source}`);
      return stat.isDirectory() || stat.isFile();
    },
  });
}

function listFiles(root: string, at = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, at)).sort()) {
    const path = at === "" ? name : posix.join(at, name);
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) out.push(...listFiles(root, path));
    else if (stat.isFile()) out.push(path);
    else throw new Error(`not a regular file: ${path}`);
  }
  return out;
}

function setModes(root: string, at = "") {
  const path = at === "" ? root : join(root, at);
  for (const name of readdirSync(path)) {
    const child = at === "" ? name : posix.join(at, name);
    const stat = lstatSync(join(root, child));
    if (stat.isDirectory()) setModes(root, child);
    else chmodSync(join(root, child), executable(child, stat.mode) ? EXEC_MODE : FILE_MODE);
  }
  chmodSync(path, DIR_MODE);
}

/**
 * Finishes a staged release in place: hashes every file, writes the manifest,
 * and makes everything read-only. Returns the manifest's digest, the anchor an
 * activation decision records.
 */
export function seal(
  stage: string,
  meta: {
    readonly id: string;
    readonly version: string;
    readonly commit: string;
    readonly tree: string;
    readonly lock: string;
    readonly bun: string;
    readonly bunVersion: string;
    readonly codexVersion?: string | undefined;
  }
): string {
  const files = listFiles(stage).map((path) => ({
    path,
    sha256: fileSha256(join(stage, path)),
    mode: octal(executable(path, lstatSync(join(stage, path)).mode) ? EXEC_MODE : FILE_MODE),
  }));
  const manifest: Manifest = {
    schema: SCHEMA,
    id: meta.id,
    version: meta.version,
    commit: meta.commit,
    tree: meta.tree,
    lock: meta.lock,
    ...(meta.codexVersion === undefined ? {} : { codexVersion: meta.codexVersion }),
    bun: { version: meta.bunVersion, sha256: fileSha256(meta.bun) },
    files,
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(stage, "manifest.json"), text);
  setModes(stage);
  return sha256(text);
}

/** Removes a directory this build created, first making read-only parts writable. */
export function removeOwned(path: string) {
  if (!existsSync(path)) return;
  const writable = (at: string) => {
    const stat = lstatSync(at);
    if (!stat.isDirectory()) return;
    chmodSync(at, 0o755);
    for (const name of readdirSync(at)) writable(join(at, name));
  };
  writable(path);
  rmSync(path, { recursive: true, force: true });
}

// Rehearsal builds both revisions with this tool. Each export selects its own
// executable. Reject stale layouts before running the install or build.
export function sourceEntry(root: string) {
  const bin = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).bin?.["agent-bus"];
  const present = ["apps/agent-bus/src/bin.ts", "src/bin.ts"].filter((path) =>
    lstatSync(join(root, path), { throwIfNoEntry: false })
  );
  const [entry] = present;
  if (
    !entry ||
    present.length !== 1 ||
    bin !== `./${entry}` ||
    !lstatSync(join(root, entry)).isFile()
  )
    throw new Error("Expected one matching agent-bus source entry");
  return entry;
}

/**
 * Bundles one entry of a source tree for Bun, as a release ships it: no
 * environment inlined, and with `id` the release identity the CLI reports.
 */
export function bundle(options: {
  readonly src: string;
  readonly entry: string;
  readonly outfile: string;
  readonly bun: string;
  readonly env?: Record<string, string>;
  readonly id?: string;
  readonly metafile?: string;
}) {
  must(
    [
      options.bun,
      "build",
      options.entry,
      "--target=bun",
      "--env=disable",
      "--minify-syntax",
      "--minify-whitespace",
      ...(options.id === undefined
        ? []
        : [`--define=AGENT_BUS_RELEASE=${JSON.stringify(options.id)}`]),
      ...(options.metafile ? [`--metafile=${options.metafile}`] : []),
      `--outfile=${options.outfile}`,
    ],
    `bundling ${options.entry}`,
    {
      cwd: options.src,
      env: options.env ?? {
        ...cleanEnv(homedir()),
        PATH: `${dirname(options.bun)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      },
    }
  );
}

const BUILTIN = new Set(builtinModules);

/**
 * Module specifiers a bundle still loads from outside itself, as Bun's own
 * parser finds them. A release bundle may name only Bun and Node builtins;
 * anything else would be resolved from wherever it happens to run.
 */
export function externalImports(code: string): ReadonlyArray<string> {
  const body = code.startsWith("#!") ? code.slice(code.indexOf("\n") + 1) : code;
  const found = new Set<string>();
  for (const { path } of new Bun.Transpiler({ loader: "js" }).scanImports(body))
    if (
      !(path === "bun" || path.startsWith("bun:") || path.startsWith("node:") || BUILTIN.has(path))
    )
      found.add(path);
  return [...found].sort();
}

const STATION_SOURCE = "apps/agent-bus/src/station-bin.ts";

/** Inspect the shipped bytes, including lazy imports through workspace links. */
export function bundleStation(options: {
  readonly src: string;
  readonly outfile: string;
  readonly bun: string;
  readonly env?: Record<string, string>;
  readonly id: string;
}) {
  const scratch = mkdtempSync(join(tmpdir(), "agent-bus-metafile-"));
  try {
    const metafile = join(scratch, "station.json");
    bundle({ ...options, entry: STATION_SOURCE, metafile });
    const graph: Bun.BuildMetafile = JSON.parse(readFileSync(metafile, "utf8"));
    const outputs = Object.values(graph.outputs);
    if (outputs.length !== 1) throw new Error("expected one station bundle");
    const src = realpathSync(options.src);
    let participant = false;
    for (const [path, input] of Object.entries(outputs[0]!.inputs)) {
      if (input.bytesInOutput <= 0) continue;
      const file = relative(src, realpathSync(resolve(src, path)));
      if (file === "apps/agent-bus/src/participant-station.ts") participant = true;
      if (
        file === "resources/installation/private-record.ts" ||
        file === "resources/native/contract.ts" ||
        file === "resources/native/runtime.ts" ||
        file.startsWith("resources/native/providers/codex/")
      )
        continue;
      if (
        /^services\/(bus|installation)\//.test(file) ||
        /^resources\/(store|coordination|native|installation)\//.test(file) ||
        /^apps\/agent-bus\/(server|cli|src\/(bin|serve|installation|local-host|station))\.ts$/.test(
          file
        )
      )
        throw new Error(`writer dependency in station bundle: ${file}`);
    }
    if (!participant) throw new Error("station bundle lacks the participant station");
    const imports = externalImports(readFileSync(options.outfile, "utf8"));
    if (imports.length) throw new Error(`external station imports: ${imports.join(", ")}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export type Built = { readonly id: string; readonly dir: string; readonly manifestSha256: string };

/**
 * Builds a release from a commit (not the worktree): export, frozen install,
 * bundle, assemble, hash, make read-only, and rename into place. Refuses to
 * replace an existing release.
 */
export function build(options: {
  readonly repo: string;
  readonly commit: string;
  readonly bun: string;
  readonly out: string;
}): Built {
  for (const [name, value] of [
    ["--bun", options.bun],
    ["--out", options.out],
  ] as const)
    if (!isAbsolute(value)) throw new Error(`${name} must be absolute`);
  const bun = realpathSync(options.bun);
  // The executable selected must be the runtime itself: a shim that runs an absolute Bun
  // answers --version alike, but its bytes would pin the shim instead of Bun.
  const runtime = must(
    [bun, "--no-env-file", "--config=/dev/null", "-e", "process.stdout.write(process.execPath)"],
    "asking the selected Bun for its executable"
  );
  if (realpathSync(runtime) !== bun)
    throw new Error("--bun is not a Bun executable itself; name the runtime it runs instead");
  const commit = must(
    ["git", "-C", options.repo, "rev-parse", "--verify", `${options.commit}^{commit}`],
    "resolving the commit"
  ).trim();
  const tree = must(
    ["git", "-C", options.repo, "rev-parse", `${commit}^{tree}`],
    "resolving the tree"
  ).trim();
  const work = realpathSync(mkdtempSync(join(tmpdir(), "agent-bus-release-")));
  let staged: string | null = null;
  try {
    const src = join(work, "src");
    mkdirSync(src);
    const archive = join(work, "source.tar");
    must(
      ["git", "-C", options.repo, "archive", "--format=tar", "-o", archive, commit],
      "exporting the commit"
    );
    must(["/usr/bin/tar", "-xf", archive, "-C", src], "unpacking the export");
    const pkg = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
    const entry = sourceEntry(src);
    const pin = pkg.engines?.bun;
    const bunVersion = must([bun, "--version"], "reading the Bun version").trim();
    if (pin !== bunVersion || pkg.packageManager !== `bun@${pin}`)
      throw new Error(`Bun ${bunVersion} does not match the commit's pin ${pin}`);
    // The two-commit release rehearsal also builds the predecessor from its own export.
    const versionFile = join(src, "packages/protocol/src/version.ts");
    const version = /export const VERSION = "([^"]+)"/.exec(
      readFileSync(existsSync(versionFile) ? versionFile : join(src, "src/version.ts"), "utf8")
    )?.[1];
    if (version === undefined) throw new Error("the commit has no VERSION");
    const id = `${version}-${commit.slice(0, 12)}`;
    const final = join(options.out, id);
    if (existsSync(final)) throw new Error(`release ${id} already exists; it is never replaced`);
    // Dependencies come from the lockfile, not the developer's node_modules.
    const env = { ...cleanEnv(homedir()), PATH: `${dirname(bun)}:/usr/bin:/bin:/usr/sbin:/sbin` };
    must(
      [bun, "install", "--production", "--frozen-lockfile", "--ignore-scripts"],
      "the frozen install",
      {
        cwd: src,
        env,
      }
    );
    must([bun, "--no-env-file", "scripts/build-viewer.ts"], "the viewer build", { cwd: src, env });
    // Stage beside the final path, so the last step is one rename within one directory.
    mkdirSync(options.out, { recursive: true });
    const stage = join(options.out, `.tmp-${id}`);
    if (existsSync(stage)) throw new Error(`a partial build of ${id} exists; inspect it first`);
    staged = stage;
    mkdirSync(join(stage, "app/dist"), { recursive: true });
    mkdirSync(join(stage, "runtime"));
    bundle({ src, entry, outfile: join(stage, "app/cli.js"), bun, env, id });
    // Historical writer-only revisions remain buildable for recovery.
    if (existsSync(join(src, STATION_SOURCE)))
      bundleStation({ src, outfile: join(stage, "app/station.js"), bun, env, id });
    // The release's own activation tools: this script bundled, and the installer.
    bundle({ src, entry: "scripts/release.ts", outfile: join(stage, "app/release.js"), bun, env });
    writeFileSync(
      join(stage, "app/install-launch-agents.sh"),
      readFileSync(join(src, "scripts/install-launch-agents.sh"))
    );
    writeFileSync(join(stage, RELEASE_BUNFIG), BUNFIG_TEXT);
    copyTree(join(src, "dist/viewer"), join(stage, "app/dist/viewer"));
    copyTree(join(src, "plugin"), join(stage, "plugin"));
    for (const client of [".claude-plugin", ".codex-plugin"]) {
      const path = join(stage, "plugin", client, "plugin.json");
      const plugin = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, `${JSON.stringify({ ...plugin, version: id }, null, 2)}\n`);
    }
    const codexPackage = join(src, "runtime/codex/package.json");
    // Older source revisions have no managed Codex. Keep their held-release build usable.
    let codexVersion: string | undefined;
    if (
      existsSync(join(src, "resources/native/providers/codex/helper.ts")) ||
      existsSync(codexPackage)
    ) {
      codexVersion = JSON.parse(readFileSync(codexPackage, "utf8")).dependencies["@openai/codex"];
      must(
        [bun, "install", "--production", "--frozen-lockfile", "--ignore-scripts"],
        "the frozen Codex install",
        { cwd: dirname(codexPackage), env }
      );

      const destination = join(stage, "runtime/codex");
      copyTree(installedCodexRoot(src), destination);
      const reported = must(
        [join(destination, "bin/codex"), "--version"],
        "checking the packaged Codex CLI"
      );
      if (reported.trim() !== `codex-cli ${codexVersion}`)
        throw new Error("packaged Codex does not match the dependency pin");
    }
    const manifestSha256 = seal(stage, {
      id,
      version,
      commit,
      tree,
      lock: fileSha256(join(src, "bun.lock")),
      bun,
      bunVersion,
      codexVersion,
    });
    if (existsSync(final)) throw new Error(`release ${id} already exists; it is never replaced`);
    renameSync(stage, final);
    staged = null;
    return { id, dir: final, manifestSha256 };
  } finally {
    // Both are this build's own: the export and install, and an unfinished stage.
    for (const path of [work, staged]) if (path !== null) removeOwned(path);
  }
}

// ---------------------------------------------------------------------------
// plugin marketplace

export const MARKETPLACE = {
  name: "agent-bus",
  owner: { name: "rawr-ai" },
  description: "agent-bus, from its active release",
  plugins: [
    {
      name: "agent-bus",
      source: "./plugin",
      description: "Wakes a Claude Code session when agent-bus mail arrives for an address it owns",
    },
  ],
};

/**
 * Points the stable marketplace's `plugin` link at a verified release's plugin,
 * by atomic rename. Creates the marketplace on first use; refuses one that is
 * not a real directory or whose `plugin` is not a link.
 */
export function selectPlugin(marketplace: string, release: string) {
  if (!isAbsolute(marketplace)) throw new Error("--marketplace must be absolute");
  if (existsSync(marketplace) && !lstatSync(marketplace).isDirectory())
    throw new Error("the marketplace is not a real directory");
  const link = join(marketplace, "plugin");
  let current: string | null = null;
  try {
    const stat = lstatSync(link);
    if (!stat.isSymbolicLink()) throw new Error("the marketplace's plugin is not a link; refusing");
    current = readlinkSync(link);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(join(marketplace, ".claude-plugin"), { recursive: true });
  const manifestPath = join(marketplace, ".claude-plugin/marketplace.json");
  const manifestText = `${JSON.stringify(MARKETPLACE, null, 2)}\n`;
  if (!existsSync(manifestPath)) writeFileSync(manifestPath, manifestText);
  else if (readFileSync(manifestPath, "utf8") !== manifestText)
    throw new Error("the marketplace manifest is not the managed one; refusing");
  const target = join(release, "plugin");
  const staged = join(marketplace, `.plugin.tmp-${process.pid}`);
  symlinkSync(target, staged);
  renameSync(staged, link);
  return { previous: current, current: target };
}

// ---------------------------------------------------------------------------
// viewer LaunchAgent

/** Launchd, injectable so tests never touch the real GUI domain. */
export type Launchd = (args: ReadonlyArray<string>) => {
  readonly status: number;
  readonly stdout?: string;
};
const launchctl: Launchd = (args) => run(["/bin/launchctl", ...args]);
const uid = () => process.getuid?.() ?? 0;
/** `launchctl print` exits with this, and only this, when no job holds the label. */
const NOT_LOADED = 113;

const VIEWER_MAIN = "/dist/viewer/main.js";
export const VIEWER_LABEL = "ai.rawr.agent-bus.viewer";

/**
 * The viewer job's binding, recognised only in the owned shape the viewer
 * runbook writes: `/usr/bin/env -i NAME=value... <bun> --no-env-file
 * <root>/dist/viewer/main.js`, run in `<root>`. A `Program` key would replace
 * the executable those arguments name, so a job with one is not owned.
 */
export function parseViewerJob(
  job: unknown,
  label: string
): { readonly env: ReadonlyArray<string>; readonly bun: string; readonly root: string } | null {
  if (job === null || typeof job !== "object") return null;
  const {
    Label,
    Program,
    ProgramArguments: args,
    WorkingDirectory,
  } = job as Record<string, unknown>;
  if (Program !== undefined) return null;
  if (Label !== label || !Array.isArray(args) || args.some((arg) => typeof arg !== "string"))
    return null;
  if (args[0] !== "/usr/bin/env" || args[1] !== "-i") return null;
  let at = 2;
  while (at < args.length && /^[A-Z_][A-Z0-9_]*=/.test(args[at])) at++;
  if (args.length !== at + 3 || args[at + 1] !== "--no-env-file") return null;
  const bun: string = args[at];
  const main: string = args[at + 2];
  if (!isAbsolute(bun) || !isAbsolute(main) || !main.endsWith(VIEWER_MAIN)) return null;
  const root = main.slice(0, -VIEWER_MAIN.length);
  if (WorkingDirectory !== root) return null;
  return { env: args.slice(2, at), bun, root };
}

/** What launchd holds under a label. */
export type LoadedJob =
  | { readonly kind: "absent" }
  | {
      readonly kind: "loaded";
      readonly path: string | null;
      readonly program: string | null;
      readonly args: ReadonlyArray<string>;
      readonly workingDirectory: string | null;
      readonly pid: string | null;
    };

/** Reads `launchctl print` output: the plist path, program, arguments, working directory, pid. */
export function parsePrinted(text: string): Extract<LoadedJob, { kind: "loaded" }> {
  const field = (name: string) => new RegExp(`^\\t${name} = (.*)$`, "m").exec(text)?.[1] ?? null;
  const block = /^\targuments = \{\n((?:\t\t.*\n)*)\t\}$/m.exec(text)?.[1] ?? "";
  return {
    kind: "loaded",
    path: field("path"),
    program: field("program"),
    args:
      block === ""
        ? []
        : block
            .replace(/\n$/, "")
            .split("\n")
            .map((line) => line.slice(2)),
    workingDirectory: field("working directory"),
    pid: field("pid"),
  };
}

/** Asks launchd about a label. Absent only on launchd's own answer; any other failure throws. */
export function inspectJob(launchd: Launchd, label: string): LoadedJob {
  const printed = launchd(["print", `gui/${uid()}/${label}`]);
  if (printed.status === NOT_LOADED) return { kind: "absent" };
  if (printed.status !== 0)
    throw new Error(`launchd could not be asked about ${label} (exit ${printed.status})`);
  return parsePrinted(printed.stdout ?? "");
}

const samePath = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
};

/**
 * Refuses a loaded job unless it is this owned viewer: loaded from this plist, with
 * no program override, in the owned shape, with the same environment (ports) as the
 * owned plist on disk. Its runtime and root may differ: a step interrupted after
 * writing the plist leaves the previous binding loaded.
 */
function requireOwnedLoaded(
  loaded: LoadedJob,
  label: string,
  plist: string,
  owned: { readonly env: ReadonlyArray<string> }
) {
  if (loaded.kind === "absent") return;
  const job = parseViewerJob(
    { Label: label, ProgramArguments: loaded.args, WorkingDirectory: loaded.workingDirectory },
    label
  );
  if (
    loaded.path === null ||
    !samePath(loaded.path, plist) ||
    loaded.program !== loaded.args[0] ||
    job === null ||
    JSON.stringify(job.env) !== JSON.stringify(owned.env)
  )
    throw new Error(`the job launchd has loaded as ${label} is not the owned viewer; refusing`);
}

const readPlist = (path: string): unknown =>
  JSON.parse(must(["/usr/bin/plutil", "-convert", "json", "-o", "-", path], "reading the plist"));

/** Writes a plist beside its final path and renames it into place, private like the runbook's. */
function writePlist(path: string, job: unknown) {
  const staged = `${path}.tmp-${process.pid}`;
  writeFileSync(staged, JSON.stringify(job), { mode: 0o600 });
  try {
    must(["/usr/bin/plutil", "-convert", "xml1", staged], "converting the plist");
    must(["/usr/bin/plutil", "-lint", "-s", staged], "checking the plist");
    renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}

/**
 * The record of a start not yet finished: written before a running viewer is
 * stopped and removed only once launchd has started it again, so a failed start
 * is finished by rerunning the step or by `viewer-restore`, not forgotten.
 */
export const pendingStart = (bindings: string, label: string) =>
  join(bindings, `${label}.start-pending`);

/**
 * The one bindings directory of a releases root: `<parent>/bindings` beside
 * `<parent>/releases`. A viewer step records the previous binding and its
 * unfinished start there, so every later step finds them from the release alone.
 */
export const bindingsOf = (release: string) => join(dirname(dirname(release)), "bindings");

/** A path as the filesystem names it: real where it exists, resolved beneath that. */
function realPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realPath(parent), basename(absolute));
  }
}

/** A `--bindings` the caller named must be the directory the rule chose; nothing else is honoured. */
function requireBindings(chosen: string, named: string | undefined, why: string) {
  if (named !== undefined && realPath(named) !== realPath(chosen))
    throw new Error(`--bindings ${named} is not ${chosen}, ${why}; refusing`);
  return chosen;
}

/**
 * Restarts the job if it was loaded, or if an earlier step stopped it and did not
 * start it again. A job that was not running stays stopped.
 */
function restartViewer(
  launchd: Launchd,
  label: string,
  plist: string,
  bindings: string,
  loaded: LoadedJob
) {
  const pending = pendingStart(bindings, label);
  if (loaded.kind === "absent" && !existsSync(pending)) return false;
  mkdirSync(bindings, { recursive: true });
  writeFileSync(pending, `${label}\n`, { mode: 0o600 });
  if (loaded.kind === "loaded") {
    const target = `gui/${uid()}/${label}`;
    launchd(["bootout", target]);
    // bootout returns before the job is gone; bootstrapping over it fails.
    let gone = false;
    for (let attempt = 0; attempt < 50 && !gone; attempt++) {
      gone = inspectJob(launchd, label).kind === "absent";
      if (!gone) Bun.sleepSync(200);
    }
    if (!gone) throw new Error(`launchd did not stop ${label}; rerun this step`);
  }
  if (launchd(["bootstrap", `gui/${uid()}`, plist]).status !== 0)
    throw new Error(
      `launchd did not start ${label}; it is stopped. Rerun this step, or viewer-restore, to start it`
    );
  rmSync(pending, { force: true });
  return true;
}

const stamp = () =>
  new Date()
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

/** The release a viewer root (`<releases>/<id>/app`) belongs to, or null for a source worktree. */
const releaseOfRoot = (root: string) =>
  basename(root) === "app" && basename(dirname(dirname(root))) === "releases"
    ? basename(dirname(root))
    : null;

/**
 * Moves an installed viewer job onto a verified release's Bun and viewer,
 * keeping its label, environment assignments (ports) and every other setting.
 * Launchd is asked first, and the loaded job must be this owned viewer. The
 * previous plist is recorded, for rollback. An absent viewer stays absent; a job
 * not in the owned shape is refused unchanged.
 */
export function rebindViewer(options: {
  readonly plist: string;
  readonly label: string;
  readonly release: string;
  readonly bun?: string | undefined;
  /** Checked only: the bindings directory is always the release's own. */
  readonly bindings?: string | undefined;
  readonly launchd?: Launchd | undefined;
}) {
  const launchd = options.launchd ?? launchctl;
  const bindings = requireBindings(
    bindingsOf(options.release),
    options.bindings,
    "the bindings directory beside this release"
  );
  if (!existsSync(options.plist)) {
    if (inspectJob(launchd, options.label).kind === "loaded")
      throw new Error(`a job is loaded as ${options.label} without its plist; refusing`);
    return { viewer: "absent" as const };
  }
  const job = readPlist(options.plist) as Record<string, unknown>;
  const bound = parseViewerJob(job, options.label);
  if (bound === null) throw new Error("the viewer job is not in the owned shape; refusing");
  const loaded = inspectJob(launchd, options.label);
  requireOwnedLoaded(loaded, options.label, options.plist, bound);
  const root = join(options.release, "app");
  mkdirSync(bindings, { recursive: true });
  // Created exclusively: a rerun within the same second gets the next name (sorting after
  // the first, which viewer-restore takes), and nothing is overwritten.
  const previous = readFileSync(options.plist);
  let record = "";
  for (let n = 0; record === ""; n++) {
    const name = `viewer.${stamp()}${n === 0 ? "" : `_${String(n).padStart(2, "0")}`}.before-${basename(options.release)}.plist`;
    try {
      writeFileSync(join(bindings, name), previous, { mode: 0o600, flag: "wx" });
      record = join(bindings, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n > 100) throw error;
    }
  }
  writePlist(options.plist, {
    ...job,
    ProgramArguments: [
      "/usr/bin/env",
      "-i",
      ...bound.env,
      realpathSync(options.bun ?? process.execPath),
      "--no-env-file",
      `${root}${VIEWER_MAIN}`,
    ],
    WorkingDirectory: root,
  });
  const restarted = restartViewer(launchd, options.label, options.plist, bindings, loaded);
  return {
    viewer: "rebound" as const,
    previousRelease: releaseOfRoot(bound.root),
    restarted,
    record: basename(record),
  };
}

/**
 * Puts back a recorded viewer plist (for example the source binding) and restarts
 * the job if it was loaded or an earlier step left its start unfinished. The
 * record's own directory is the bindings directory: the unfinished start is
 * looked for, and recorded, beside it. While the installed job runs a release,
 * the record must come from that release's bindings directory, where the step
 * that bound it left any unfinished start.
 */
export function restoreViewer(options: {
  readonly plist: string;
  readonly label: string;
  readonly from: string;
  /** Checked only: the bindings directory is the record's own. */
  readonly bindings?: string | undefined;
  readonly launchd?: Launchd | undefined;
}) {
  const launchd = options.launchd ?? launchctl;
  const job = readPlist(options.from);
  const bound = parseViewerJob(job, options.label);
  if (bound === null) throw new Error("the recorded plist is not an owned viewer job; refusing");
  const installed = existsSync(options.plist)
    ? parseViewerJob(readPlist(options.plist), options.label)
    : null;
  if (existsSync(options.plist) && installed === null)
    throw new Error("the installed viewer job is not in the owned shape; refusing");
  const loaded = inspectJob(launchd, options.label);
  if (loaded.kind === "loaded" && installed === null)
    throw new Error(`a job is loaded as ${options.label} without its plist; refusing`);
  if (installed !== null) requireOwnedLoaded(loaded, options.label, options.plist, installed);
  const bindings = requireBindings(
    dirname(realPath(options.from)),
    options.bindings,
    "the directory holding the record"
  );
  if (installed !== null && releaseOfRoot(installed.root) !== null) {
    const expected = bindingsOf(dirname(installed.root));
    if (realPath(expected) !== bindings)
      throw new Error(
        `the record is not in ${expected}, the bindings directory of the installed release; restore from a record there`
      );
  }
  writePlist(options.plist, job);
  const restarted = restartViewer(launchd, options.label, options.plist, bindings, loaded);
  return { viewer: "restored" as const, release: releaseOfRoot(bound.root), restarted };
}

// ---------------------------------------------------------------------------
// status

/** What a launcher binds: a source checkout (v1), a release (v3), or neither. */
export function readLauncher(path: string):
  | { readonly kind: "absent" | "foreign" }
  | { readonly kind: "source"; readonly entry: string }
  | {
      readonly kind: "release";
      readonly release: string;
      readonly bun: string;
      readonly role: ReleaseRole;
    } {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return { kind: "absent" };
  }
  if (stat.isSymbolicLink()) return { kind: "source", entry: readlinkSync(path) };
  if (!stat.isFile()) return { kind: "foreign" };
  const text = readFileSync(path, "utf8");
  const release = parseReleaseLauncher(text);
  if (release !== null) return { kind: "release", ...release };
  const v1 =
    /^#!\/bin\/sh\n# agent-bus managed runtime launcher v1\nexec '[^\n]*' --no-env-file '([^\n]*)' "\$@"\n$/.exec(
      text
    );
  return v1 ? { kind: "source", entry: v1[1]!.replaceAll("'\\''", "'") } : { kind: "foreign" };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

type ReleaseRole = "writer" | "station";
const releaseEntry = (role: ReleaseRole) => (role === "station" ? "app/station.js" : "app/cli.js");
export const releaseLauncher = (release: string, bun: string, role: ReleaseRole = "writer") =>
  `${LAUNCHER_HEADER}${quote(bun)} --no-env-file --config=${quote(join(release, RELEASE_BUNFIG))} ${quote(join(release, releaseEntry(role)))} "$@"\n`;

export function parseReleaseLauncher(text: string) {
  if (!text.startsWith(LAUNCHER_HEADER)) return null;
  const match =
    /^'((?:[^']|'\\'')*)' --no-env-file --config='((?:[^']|'\\'')*)\/app\/bunfig\.toml' /.exec(
      text.slice(LAUNCHER_HEADER.length)
    );
  if (match === null) return null;
  const bun = match[1]!.replaceAll("'\\''", "'");
  const release = match[2]!.replaceAll("'\\''", "'");
  if (
    ![bun, release].every(
      (path) => isAbsolute(path) && normalize(path) === path && !path.includes("\n")
    )
  )
    return null;
  for (const role of ["writer", "station"] as const)
    if (releaseLauncher(release, bun, role) === text) return { release, bun, role };
  return null;
}

function runtimeMatches(release: string, bun: string, role: ReleaseRole) {
  try {
    const manifest: Manifest = JSON.parse(readFileSync(join(release, "manifest.json"), "utf8"));
    const path = releaseEntry(role);
    const file = join(release, path);
    const entries = manifest.files.filter((entry) => entry.path === path);
    return (
      entries.length === 1 &&
      lstatSync(file).isFile() &&
      fileSha256(file) === entries[0]!.sha256 &&
      lstatSync(bun).isFile() &&
      fileSha256(bun) === manifest.bun.sha256
    );
  } catch {
    return false;
  }
}

/** A job as status sees it: launchd's answer, and the running process's own arguments. */
export type JobState =
  | { readonly state: "absent" | "stopped" | "unknown" }
  | { readonly state: "running"; readonly command: string };

function jobState(
  launchd: Launchd,
  label: string,
  processOf: (pid: string) => string | null
): JobState {
  let loaded: LoadedJob;
  try {
    loaded = inspectJob(launchd, label);
  } catch {
    return { state: "unknown" };
  }
  if (loaded.kind === "absent") return { state: "absent" };
  if (loaded.pid === null || !/^\d+$/.test(loaded.pid)) return { state: "stopped" };
  const command = processOf(loaded.pid);
  return command === null ? { state: "unknown" } : { state: "running", command };
}

const psCommand = (pid: string) => {
  const ps = run(["/bin/ps", "-o", "command=", "-p", pid]);
  return ps.status === 0 && ps.stdout.trim() !== "" ? ps.stdout.trim() : null;
};

/** The exact command lines a release's serve and viewer run as. */
export const releaseCommands = (release: string, bun: string, role: ReleaseRole = "writer") => ({
  serve: `${bun} --no-env-file --config=${release}/${RELEASE_BUNFIG} ${release}/${releaseEntry(role)} serve`,
  viewer: `${bun} --no-env-file ${release}/app${VIEWER_MAIN}`,
});

/**
 * The standalone release marketplace directory: `release` when it is a real
 * directory whose `plugin` link names the launcher's `<release>/plugin` or a
 * `<releases>/<id>/plugin` directory, `absent` when the directory does not
 * exist, `excluded` when `--marketplace none` was given, `foreign` for any
 * other on-disk shape (such as an empty leftover directory or non-release
 * target), and `unknown` when it cannot be inspected or is not canonical.
 */
export type MarketplaceState = "absent" | "excluded" | "release" | "foreign" | "unknown";

function inspectMarketplace(
  path: string | null,
  expectedRelease: string | null
): {
  readonly state: MarketplaceState;
  readonly target: string | null;
  readonly release: string | null;
} {
  if (path === null) return { state: "excluded", target: null, release: null };
  if (!isAbsolute(path)) return { state: "unknown", target: null, release: null };
  // Strip trailing separators so lstat inspects a symlink standing at `path` itself
  // rather than dereferencing it, and require `normalize(trimmed) === trimmed` so
  // `lstat(trimmed)` and `join(trimmed, "plugin")` cannot resolve different directories
  // across an intermediate symlink + `..`.
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "" || normalize(trimmed) !== trimmed)
    return { state: "unknown", target: null, release: null };
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(trimmed);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "absent", target: null, release: null }
      : { state: "unknown", target: null, release: null };
  }
  if (!dirStat.isDirectory()) return { state: "foreign", target: null, release: null };
  const link = join(trimmed, "plugin");
  let linkStat: ReturnType<typeof lstatSync>;
  try {
    linkStat = lstatSync(link);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "foreign", target: null, release: null }
      : { state: "unknown", target: null, release: null };
  }
  if (!linkStat.isSymbolicLink()) return { state: "foreign", target: null, release: null };
  let target: string;
  try {
    target = readlinkSync(link);
  } catch {
    return { state: "unknown", target: null, release: null };
  }
  const validTarget =
    isAbsolute(target) &&
    !target.endsWith("/") &&
    normalize(target) === target &&
    basename(target) === "plugin" &&
    dirname(target) !== "/";
  const release = validTarget
    ? (expectedRelease !== null && target === join(expectedRelease, "plugin")) ||
      basename(dirname(dirname(target))) === "releases"
      ? basename(dirname(target))
      : null
    : null;
  return release === null
    ? { state: "foreign", target, release: null }
    : { state: "release", target, release };
}

type ClientInspectionFailure = "timeout" | "signal" | "output-limit" | "failed" | "incomplete";

/**
 * One client's agent-bus plugin registrations from its native local listings:
 * installed with their marketplace owners, versions and
 * whether every installed entry is enabled, absent, excluded (left out of this
 * report on purpose), or unknown (no client could be asked, or it could not
 * answer). Every `agent-bus@...` registration is included so duplicate or
 * mixed-marketplace residue cannot hide behind the active one. A client that
 * cannot be inspected is never taken to be absent.
 */
export type ClientPlugin =
  | {
      readonly state: "installed";
      readonly marketplaces: ReadonlyArray<string>;
      readonly versions: ReadonlyArray<string>;
      readonly enabled: boolean;
    }
  | { readonly state: "absent" | "excluded" }
  | { readonly state: "unknown"; readonly reason?: ClientInspectionFailure };

/** A client's listing, or null for a client excluded from the report. */
export type ClientList = (
  client: "claude" | "codex"
) => { status: number; stdout: string } | { failure: ClientInspectionFailure } | null;

const agentBusMarketplace = (pluginId: string): string | null => {
  if (pluginId === "agent-bus") return "";
  return pluginId.startsWith("agent-bus@") ? pluginId.slice("agent-bus@".length) : null;
};

export function clientPlugin(list: ClientList, client: "claude" | "codex"): ClientPlugin {
  const listed = list(client);
  if (listed === null) return { state: "excluded" };
  if ("failure" in listed) return { state: "unknown", reason: listed.failure };
  if (listed.status !== 0) return { state: "unknown" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(listed.stdout);
  } catch {
    return { state: "unknown" };
  }
  let entries: Array<{
    readonly marketplace: string;
    readonly version: unknown;
    readonly enabled: unknown;
  }> | null = null;
  if (client === "claude") {
    if (
      Array.isArray(parsed) &&
      parsed.every(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          typeof (entry as Record<string, unknown>).id === "string"
      )
    ) {
      entries = [];
      for (const entry of parsed as Array<Record<string, unknown>>) {
        const marketplace = agentBusMarketplace(entry.id as string);
        if (marketplace === null) {
          if (entry.name === "agent-bus") return { state: "unknown" };
          continue;
        }
        if (entry.name !== undefined && entry.name !== "agent-bus") return { state: "unknown" };
        entries.push({ marketplace, version: entry.version, enabled: entry.enabled });
      }
    }
  } else {
    const installed = (parsed as { installed?: unknown })?.installed;
    if (
      Array.isArray(installed) &&
      installed.every(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          typeof (entry as Record<string, unknown>).pluginId === "string"
      )
    ) {
      entries = [];
      for (const entry of installed as Array<Record<string, unknown>>) {
        const marketplace = agentBusMarketplace(entry.pluginId as string);
        if (marketplace === null) {
          if (entry.name === "agent-bus") return { state: "unknown" };
          continue;
        }
        // In Codex `installed`, `installed: false` means config.toml residue whose cache or
        // marketplace is missing; never skip it for an `agent-bus` entry.
        if (entry.installed !== undefined && entry.installed !== true) return { state: "unknown" };
        if (entry.name !== undefined && entry.name !== "agent-bus") return { state: "unknown" };
        if (entry.marketplaceName !== undefined && entry.marketplaceName !== marketplace)
          return { state: "unknown" };
        entries.push({ marketplace, version: entry.version, enabled: entry.enabled });
      }
    }
  }
  if (entries === null) return { state: "unknown" };
  if (entries.length === 0) return { state: "absent" };
  if (
    entries.some(
      (entry) =>
        entry.marketplace === "" ||
        entry.marketplace.trim() !== entry.marketplace ||
        typeof entry.version !== "string" ||
        entry.version === "" ||
        entry.version.trim() !== entry.version ||
        entry.version === "unknown" ||
        typeof entry.enabled !== "boolean"
    )
  )
    return { state: "unknown" };
  return {
    state: "installed",
    marketplaces: [...new Set(entries.map((entry) => entry.marketplace))].sort(),
    versions: entries.map((entry) => entry.version as string).sort(),
    enabled: entries.every((entry) => entry.enabled === true),
  };
}

/**
 * A client's executable for status: a path, null when the client is excluded on purpose,
 * or undefined when none was named and none was found, which reports it unknown.
 */
export type ClientBin = string | null | undefined;

/** The executable `--claude` or `--codex` names: a path, `none` to exclude, or PATH's. */
export const clientBin = (named: string | undefined, onPath: string | null): ClientBin =>
  named === "none" ? null : (named ?? onPath ?? undefined);

/** The standalone marketplace directory `--marketplace` names, or null when `none`. */
export const marketplaceDir = (named: string | undefined, defaultDir: string): string | null => {
  if (named === "none") return null;
  const chosen = named ?? defaultDir;
  if (!isAbsolute(chosen)) throw new Error("--marketplace must be an absolute path or none");
  const trimmed = chosen.replace(/\/+$/, "");
  if (trimmed === "" || normalize(trimmed) !== trimmed)
    throw new Error("--marketplace must name a marketplace directory or none");
  return trimmed;
};

const incomplete = { failure: "incomplete" } as const;
const localDirectory = (path: unknown): path is string =>
  typeof path === "string" && isAbsolute(path) && statSync(path).isDirectory();
const table = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Listing = NonNullable<ReturnType<ClientList>>;

/**
 * Codex's filtered list can omit a configured plugin whose cache or source is gone.
 * Check both directions against the selected home, including disabled registrations.
 * Keep unrelated plugin data and all source paths out of the returned inventory.
 */
function localCodexList(
  home: string,
  run: (args: string[]) => Listing,
  maxBuffer: number
): Listing {
  const file = join(home, "config.toml");
  const readConfig = () => {
    if (!lstatSync(file, { throwIfNoEntry: false })) return "";
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > maxBuffer) throw new Error("Invalid Codex configuration");
    return readFileSync(file, "utf8");
  };
  try {
    if (!localDirectory(home)) return incomplete;
    const before = readConfig();
    const config = Bun.TOML.parse(before);
    if (!table(config)) return incomplete;
    const sources = config.marketplaces ?? {};
    const plugins = config.plugins ?? {};
    if (!table(sources) || !table(plugins)) return incomplete;
    const pending = new Map<string, boolean>();
    for (const [id, registration] of Object.entries(plugins)) {
      if (agentBusMarketplace(id) === null) continue;
      if (!table(registration) || typeof registration.enabled !== "boolean") return incomplete;
      pending.set(id, registration.enabled);
    }

    const discovery = run(["marketplace", "list", "--json"]);
    if ("failure" in discovery) return discovery;
    const catalogue: unknown = JSON.parse(discovery.stdout);
    if (!table(catalogue) || !Array.isArray(catalogue.marketplaces)) return incomplete;
    const names = new Set<string>();
    for (const market of catalogue.marketplaces) {
      if (!table(market)) return incomplete;
      const { name, root, marketplaceSource } = market;
      if (
        typeof name !== "string" ||
        !name ||
        name.trim() !== name ||
        // Codex reserves this filter for the remote catalogue, even on a local name collision.
        name === "openai-curated-remote" ||
        names.has(name) ||
        !localDirectory(root)
      )
        return incomplete;
      // A built-in marketplace can have no declared source. Check every declared
      // source even if it came from outside this home's marketplace table.
      if (marketplaceSource !== undefined || Object.hasOwn(sources, name)) {
        if (!table(marketplaceSource)) return incomplete;
        const { source, sourceType } = marketplaceSource;
        if (
          typeof source !== "string" ||
          !source ||
          (sourceType !== "git" && sourceType !== "local")
        )
          return incomplete;
        if (
          sourceType === "local" &&
          (!localDirectory(source) || realpathSync(source) !== realpathSync(root))
        )
          return incomplete;
        if (Object.hasOwn(sources, name)) {
          const declared = sources[name];
          if (!table(declared) || declared.source !== source || declared.source_type !== sourceType)
            return incomplete;
        }
      }
      names.add(name);
    }
    if (Object.keys(sources).some((name) => !names.has(name))) return incomplete;

    const installed = [];
    for (const name of names) {
      const listed = run(["list", "--marketplace", name, "--json"]);
      if ("failure" in listed) return listed;
      const result: unknown = JSON.parse(listed.stdout);
      if (!table(result) || !Array.isArray(result.installed)) return incomplete;
      for (const row of result.installed) {
        if (!table(row) || typeof row.pluginId !== "string") return incomplete;
        const owner = agentBusMarketplace(row.pluginId);
        if (owner === null && row.name !== "agent-bus") continue;
        if (
          owner !== name ||
          row.marketplaceName !== name ||
          row.name !== "agent-bus" ||
          !table(row.source) ||
          row.source.source !== "local" ||
          !localDirectory(row.source.path) ||
          row.installed !== true ||
          !pending.has(row.pluginId) ||
          pending.get(row.pluginId) !== row.enabled
        )
          return incomplete;
        pending.delete(row.pluginId);
        installed.push({ pluginId: row.pluginId, version: row.version, enabled: row.enabled });
      }
    }
    if (pending.size || readConfig() !== before) return incomplete;
    return { status: 0, stdout: JSON.stringify({ installed }) };
  } catch {
    return incomplete;
  }
}

// Native local load errors normally exit nonzero. Refuse the same evidence from
// a wrapper that exits zero. A remote-only warning says nothing about local rows.
const localListingFailure =
  /^(?:(?:Error|Warning): )?failed to (?:load (?:configured marketplace snapshot|marketplace)\(s\)|list (?:plugin marketplaces|marketplace plugins))(?::|$)/m;

/** Each client has one deadline and one byte allowance per stream across all calls. */
export const nativeClientList =
  (
    bins: { claude: ClientBin; codex: ClientBin },
    { timeout = 10_000, maxBuffer = 64 * 1024 * 1024, environment = process.env } = {}
  ): ClientList =>
  (client) => {
    const bin = bins[client];
    if (bin === null) return null;
    if (bin === undefined || !existsSync(bin)) return { status: 127, stdout: "" };
    const env: Record<string, string> = {
      HOME: environment.HOME ?? homedir(),
      PATH: environment.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    };
    for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"])
      if (environment[name] !== undefined) env[name] = environment[name]!;
    const deadline = performance.now() + timeout;
    let stdout = 0;
    let stderr = 0;
    const run = (args: string[]): Listing => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) return { failure: "timeout" };
      try {
        const result = Bun.spawnSync([bin, "plugin", ...args], {
          cwd: "/",
          env,
          stdin: "ignore",
          stdout: "pipe",
          stderr: client === "codex" ? "pipe" : "ignore",
          timeout: remaining,
          killSignal: "SIGKILL",
          maxBuffer,
        });
        if (result.exitedDueToTimeout) return { failure: "timeout" };
        // Bun can report success and exit code zero when the output limit was hit.
        stdout += result.stdout.length;
        stderr += result.stderr?.length ?? 0;
        if (result.exitedDueToMaxBuffer || stdout > maxBuffer || stderr > maxBuffer)
          return { failure: "output-limit" };
        if (result.signalCode) return { failure: "signal" };
        if (!result.success) return { failure: "failed" };
        if (
          client === "codex" &&
          (!result.stderr || localListingFailure.test(result.stderr.toString()))
        )
          return incomplete;
        return { status: 0, stdout: result.stdout.toString() };
      } catch {
        return { failure: "failed" };
      }
    };
    if (client === "claude") return run(["list", "--json"]);
    const result = localCodexList(env.CODEX_HOME ?? join(env.HOME!, ".codex"), run, maxBuffer);
    return performance.now() >= deadline ? { failure: "timeout" } : result;
  };

/**
 * The release each surface names, and whether every inspected surface agrees on a
 * coherent deployment of the launcher's release, live: the running serve and
 * viewer by their own command lines, and Claude/Codex plugins either through the
 * standalone release marketplace (exactly one enabled `agent-bus@agent-bus`
 * registration per participating client at the launcher's release) or through
 * `rawr-hq` (exactly one enabled `agent-bus@rawr-hq` registration per
 * participating client at one shared version, with the standalone marketplace
 * directory absent or excluded). Anything that cannot be inspected is reported as
 * unknown and never agrees. Agreement checks Claude/Codex topology only, not
 * projected file contents, immutable tags, Antigravity plugins or what already
 * running sessions loaded.
 */
export function status(options: {
  readonly launcher: string;
  readonly marketplace: string | null;
  readonly label: string;
  readonly viewerLabel: string;
  readonly viewerPlist: string;
  /** Looked in as well as the bindings directories of the launcher's and the viewer's releases. */
  readonly bindings?: string | undefined;
  readonly clients: ClientList;
  readonly launchd?: Launchd | undefined;
  readonly processOf?: (pid: string) => string | null;
}) {
  const launchd = options.launchd ?? launchctl;
  const processOf = options.processOf ?? psCommand;
  const launcher = readLauncher(options.launcher);
  const release = launcher.kind === "release" ? launcher.release : null;
  const id = release === null ? null : basename(release);
  const expected =
    launcher.kind === "release"
      ? releaseCommands(launcher.release, launcher.bun, launcher.role)
      : null;
  const marketplace = inspectMarketplace(options.marketplace, release);
  const serve = jobState(launchd, options.label, processOf);
  let viewer: "absent" | "foreign" | "source" | "release" | "unknown" = "absent";
  let viewerBinding: ReturnType<typeof parseViewerJob> = null;
  if (existsSync(options.viewerPlist)) {
    try {
      viewerBinding = parseViewerJob(readPlist(options.viewerPlist), options.viewerLabel);
      viewer =
        viewerBinding === null
          ? "foreign"
          : releaseOfRoot(viewerBinding.root) === null
            ? "source"
            : "release";
    } catch {
      viewer = "unknown";
    }
  }
  const viewerJob = jobState(launchd, options.viewerLabel, processOf);
  // A step leaves an unfinished start beside the release it bound, or beside the record it
  // restored from; for a release that is the same directory. Any of them counts.
  const viewerRelease =
    viewerBinding !== null && releaseOfRoot(viewerBinding.root) !== null
      ? dirname(viewerBinding.root)
      : null;
  const viewerStartPending = [
    release === null ? null : bindingsOf(release),
    viewerRelease === null ? null : bindingsOf(viewerRelease),
    options.bindings ?? null,
  ].some((dir) => dir !== null && existsSync(pendingStart(dir, options.viewerLabel)));
  const claude = clientPlugin(options.clients, "claude");
  const codex = clientPlugin(options.clients, "codex");
  const standaloneClientAgrees = (client: ClientPlugin) =>
    client.state === "excluded" ||
    (client.state === "installed" &&
      client.enabled &&
      client.marketplaces.length === 1 &&
      client.marketplaces[0] === "agent-bus" &&
      client.versions.length === 1 &&
      client.versions[0] === id);
  const inspectedClients = [claude, codex].filter((client) => client.state !== "excluded");
  const isRawrInstalled = (
    client: ClientPlugin
  ): client is Extract<ClientPlugin, { readonly state: "installed" }> =>
    client.state === "installed" &&
    client.enabled &&
    client.marketplaces.length === 1 &&
    client.marketplaces[0] === "rawr-hq" &&
    client.versions.length === 1 &&
    client.versions[0] !== "local";
  const standaloneAgrees =
    release !== null &&
    marketplace.state === "release" &&
    marketplace.target === join(release, "plugin") &&
    standaloneClientAgrees(claude) &&
    standaloneClientAgrees(codex);
  const rawrMarketplaceAgrees =
    (marketplace.state === "absent" || marketplace.state === "excluded") &&
    (inspectedClients.length === 0
      ? marketplace.state === "excluded"
      : inspectedClients.every(isRawrInstalled) &&
        new Set(inspectedClients.map((client) => client.versions[0])).size === 1);
  const releaseIn = (command: string, pattern: RegExp) => pattern.exec(command)?.[1] ?? null;
  return {
    launcher: launcher.kind,
    launcherRelease: id,
    launcherRole: launcher.kind === "release" ? launcher.role : null,
    marketplace: marketplace.state,
    pluginRelease: marketplace.release,
    serve: serve.state,
    serveRole:
      serve.state !== "running"
        ? null
        : /\/app\/station\.js serve$/.test(serve.command)
          ? "station"
          : /\/app\/cli\.js serve$/.test(serve.command)
            ? "writer"
            : null,
    serveRelease:
      serve.state === "running"
        ? releaseIn(serve.command, /\/releases\/([^/ ]+)\/app\/(?:cli|station)\.js serve$/)
        : null,
    viewer,
    viewerRelease: viewerBinding === null ? null : releaseOfRoot(viewerBinding.root),
    viewerJob: viewerJob.state,
    viewerRunningRelease:
      viewerJob.state === "running"
        ? releaseIn(viewerJob.command, /\/releases\/([^/ ]+)\/app\/dist\/viewer\/main\.js$/)
        : null,
    viewerStartPending,
    claudePlugin: claude,
    codexPlugin: codex,
    codexRemoteCatalogue: "not-checked" as const,
    agree:
      release !== null &&
      expected !== null &&
      serve.state === "running" &&
      serve.command === expected.serve &&
      launcher.kind === "release" &&
      runtimeMatches(release, launcher.bun, launcher.role) &&
      (viewer === "absent"
        ? viewerJob.state === "absent"
        : viewer === "release" &&
          viewerBinding?.root === join(release, "app") &&
          viewerBinding?.bun === launcher.bun &&
          viewerJob.state === "running" &&
          viewerJob.command === expected.viewer) &&
      !viewerStartPending &&
      (standaloneAgrees || rawrMarketplaceAgrees),
  };
}

// ---------------------------------------------------------------------------
// command line

function flags(argv: ReadonlyArray<string>) {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      if (named.has(arg)) throw new Error(`${arg} was supplied more than once`);
      named.set(arg, value);
      i++;
    } else positional.push(arg);
  }
  return { positional, named };
}

const dataHome = () => join(homedir(), ".local/share/agent-bus");

/** The command line, with launchd injectable so its recovery paths can be tested whole. */
export function main(
  argv: ReadonlyArray<string>,
  deps: { readonly launchd?: Launchd } = {}
): number {
  const [command, ...rest] = argv;
  const { positional, named } = flags(rest);
  const required = (name: string) => {
    const value = named.get(name);
    if (value === undefined) throw new Error(`${name} is required`);
    return value;
  };
  const viewerLabel = () => named.get("--viewer-label") ?? VIEWER_LABEL;
  const bindings = () => named.get("--bindings") ?? join(dataHome(), "bindings");
  const viewerPlist = () =>
    named.get("--plist") ?? join(homedir(), "Library/LaunchAgents", `${viewerLabel()}.plist`);
  switch (command) {
    case "build": {
      const built = build({
        repo: positional[0] ?? process.cwd(),
        commit: named.get("--commit") ?? "HEAD",
        bun: required("--bun"),
        out: required("--out"),
      });
      const verdict = verify(built.dir, { expect: built.manifestSha256, bun: required("--bun") });
      console.log(
        JSON.stringify({
          id: built.id,
          manifestSha256: built.manifestSha256,
          verified: verdict.ok,
          problems: verdict.problems,
        })
      );
      return verdict.ok ? 0 : 1;
    }
    case "verify": {
      const dir = positional[0];
      if (dir === undefined) throw new Error("verify needs a release directory");
      const role = named.get("--role");
      if (role !== undefined && role !== "station" && role !== "writer")
        throw new Error("invalid --role");
      const verdict = verify(dir, { expect: required("--expect"), bun: named.get("--bun"), role });
      console.log(JSON.stringify(verdict));
      return verdict.ok ? 0 : 1;
    }
    case "plugin": {
      const dir = positional[0];
      if (dir === undefined) throw new Error("plugin needs a release directory");
      const verdict = verify(dir, { expect: required("--expect"), bun: named.get("--bun") });
      if (!verdict.ok) {
        console.log(JSON.stringify({ selected: false, problems: verdict.problems }));
        return 1;
      }
      const moved = selectPlugin(required("--marketplace"), verdict.root!);
      console.log(
        JSON.stringify({
          selected: true,
          release: verdict.id,
          previousRelease: moved.previous === null ? null : basename(dirname(moved.previous)),
        })
      );
      return 0;
    }
    case "viewer": {
      const dir = positional[0];
      if (dir === undefined) throw new Error("viewer needs a release directory");
      const verdict = verify(dir, { expect: required("--expect"), bun: named.get("--bun") });
      if (!verdict.ok) {
        console.log(JSON.stringify({ viewer: "unchanged", problems: verdict.problems }));
        return 1;
      }
      console.log(
        JSON.stringify(
          rebindViewer({
            plist: viewerPlist(),
            label: viewerLabel(),
            release: verdict.root!,
            bun: named.get("--bun"),
            bindings: named.get("--bindings"),
            launchd: deps.launchd,
          })
        )
      );
      return 0;
    }
    case "viewer-restore": {
      console.log(
        JSON.stringify(
          restoreViewer({
            plist: viewerPlist(),
            label: viewerLabel(),
            from: required("--from"),
            bindings: named.get("--bindings"),
            launchd: deps.launchd,
          })
        )
      );
      return 0;
    }
    case "status": {
      console.log(
        JSON.stringify(
          status({
            launcher: named.get("--launcher") ?? join(homedir(), ".local/bin/agent-bus"),
            marketplace: marketplaceDir(
              named.get("--marketplace"),
              join(dataHome(), "marketplace")
            ),
            label: named.get("--label") ?? "ai.rawr.agent-bus",
            viewerLabel: viewerLabel(),
            viewerPlist: viewerPlist(),
            bindings: bindings(),
            launchd: deps.launchd,
            clients: nativeClientList({
              claude: clientBin(named.get("--claude"), Bun.which("claude")),
              codex: clientBin(named.get("--codex"), Bun.which("codex")),
            }),
          })
        )
      );
      return 0;
    }
    default:
      console.error(
        "usage: release.ts build|verify|plugin|viewer|viewer-restore|status (see the header of this file)"
      );
      return 2;
  }
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
