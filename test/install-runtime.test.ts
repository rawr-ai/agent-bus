import { aroundEach, expect, type TestContext, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  rmdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { releaseLauncher, removeOwned, sourceEntry } from "../scripts/release.ts";
import { fakeRelease, mutate, replaceSealed, reseal } from "./release-fixture.ts";

const installer = resolve(import.meta.dir, "../scripts/install-launch-agents.sh");
const manifest = await Bun.file(
  resolve(import.meta.dir, "../plugin/.claude-plugin/plugin.json")
).json();
const hookCommand: string = manifest.hooks.SessionStart.find(
  (group: { hooks: Array<{ asyncRewake?: boolean }> }) =>
    group.hooks.some((hook) => hook.asyncRewake)
).hooks[0].command;
const codexManifest = await Bun.file(
  resolve(import.meta.dir, "../plugin/.codex-plugin/plugin.json")
).json();
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

// Release and activation cases run several bounded commands plus fixture setup and cleanup.
const RELEASE_TEST_TIMEOUT_MS = 30_000;

type Role = "station" | "writer";
const releaseArgs = ({ dir, digest, bun }: ReturnType<typeof fakeRelease>, role?: Role) => [
  "--release",
  dir,
  "--expect",
  digest,
  "--bun",
  bun,
  ...(role ? ["--role", role] : []),
];

// A timed-out test can resume an await during the next test. Keep its original signal.
const context = new AsyncLocalStorage<TestContext>();
aroundEach((run, scope) => context.run(scope, run));

function currentTest() {
  const scope = context.getStore();
  if (!scope) throw new Error("Installer commands require an active test");
  scope.signal.throwIfAborted();
  return scope;
}

async function command(args: string[], env: Record<string, string>, cwd: string, stdin = "") {
  const scope = currentTest();
  const child = Bun.spawn(args, {
    cwd,
    env,
    detached: true,
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let active = true;
  const stop = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  const timer = setTimeout(stop, 8_000);
  const output = [
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ] as const;
  // The shell can exit before a descendant closes the pipes.
  const drained = Promise.allSettled(output).then(() => {
    active = false;
    clearTimeout(timer);
  });
  // TestContext runs this before the earlier fixture cleanup, even on timeout.
  scope.onTestFinished(() => {
    stop();
    return drained;
  });
  try {
    const [exitCode, stdout, stderr] = await Promise.all(output);
    scope.signal.throwIfAborted();
    return { exitCode, stdout, stderr };
  } finally {
    await drained;
  }
}

async function executable(path: string, content: string) {
  await writeFile(path, `#!/bin/sh\nset -eu\n${content}\n`, { mode: 0o755 });
}

/** An established installation identity, as initialize-installation writes it. */
const IDENTITY = "0b6c1f5e-3d2a-4c7b-9e8f-1a2b3c4d5e6f";

async function fixture() {
  const scope = currentTest();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-bus-install-"));
  // Some tests release several fixtures in sequence. Keep eager disposal and
  // cover setup failures and timeouts that skip the caller's finally block.
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    removeOwned(root);
    disposed = true;
  };
  scope.onTestFinished(dispose);
  const home = join(root, "home with a 'quote' & <xml>");
  const repo = join(root, "source with a 'quote' & <xml>");
  const tools = join(root, "tools");
  const bus = join(home, "state 'quoted' & <xml>");
  const agents = join(home, "Library/LaunchAgents");
  const launcher = join(home, ".local/bin/agent-bus");
  const label = "test.agent-bus.runtime";
  const toolLog = join(root, "tool-calls");
  // Finish recursive creation before yielding. A late continuation could
  // otherwise recreate a root that teardown has already removed.
  for (const dir of [
    tools,
    join(repo, "apps/agent-bus/src"),
    join(home, ".bun/bin"),
    join(home, ".local/bin"),
    agents,
    join(bus, "fluree/.fluree"),
  ])
    mkdirSync(dir, { recursive: true });
  await writeFile(toolLog, "");
  await writeFile(
    join(repo, "package.json"),
    JSON.stringify({
      bin: { "agent-bus": "./apps/agent-bus/src/bin.ts" },
      engines: { bun: Bun.version },
      packageManager: `bun@${Bun.version}`,
    })
  );
  const entry = join(repo, "apps/agent-bus/src/bin.ts");
  await writeFile(
    entry,
    `if (process.argv[2] === "verify-serve-binding") console.log("serve-binding-v1");
else console.log(JSON.stringify({runtime: process.env.BINDING_RUNTIME, args: process.argv.slice(2), dotenv: process.env.BINDING_DOTENV ?? null}));\n`
  );
  await writeFile(join(bus, ".env"), "BINDING_DOTENV=must-not-load\n");
  await writeFile(join(bus, "config.json"), '{"kept":"config"}\n');
  await writeFile(join(bus, "fluree-token"), "existing.token.signature\n", { mode: 0o600 });
  await writeFile(join(bus, "installation-id"), `${IDENTITY}\n`, { mode: 0o600 });
  await writeFile(
    join(bus, "fluree-key.json"),
    '{"did":"did:key:kept","privateKey":{"hex":"kept"}}\n',
    { mode: 0o600 }
  );
  for (const suffix of ["fluree", "tunnel"])
    await writeFile(join(agents, `${label}.${suffix}.plist`), `keep ${suffix}\n`);
  await executable(
    join(tools, "launchctl"),
    `printf 'launchctl %s\\n' "$*" >> ${quote(toolLog)}\n[ "$1" != print ] || exit 113\n[ "$1" != bootstrap ] || [ "\${FAIL_BOOTSTRAP:-}" != 1 ]`
  );
  // An unqualified macOS mktemp can write outside the fixture even with TMPDIR set.
  await executable(join(tools, "mktemp"), '[ "$#" -gt 0 ] || exit 92\nexec /usr/bin/mktemp "$@"');
  await executable(
    join(tools, "curl"),
    `log=${quote(toolLog)}
probe="http://127.0.0.1:47890/v1/fluree/exists/agent-bus%3Amain"
args="-s -o /dev/null -w %{http_code}"
case "$# $*" in
  "2 -fsS http://127.0.0.1:"*"/health")
    port="\${2#http://127.0.0.1:}"
    case "\${port%/health}" in ""|*[!0-9]*) exit 92 ;; esac
    printf 'curl -fsS %s\\n' "$2" >> "$log" ;;
  "6 $args $probe")
    echo anonymous >> "$log"
    if [ "\${AUTH_CASE:-}" = open ]; then printf 200; else printf 401; fi ;;
  "8 $args -H @- $probe")
    [ "\${probe_token+x}" != x ] || exit 92
    # Compare the complete stream, including the final LF, without logging the header.
    { printf 'Authorization: Bearer %s\\n' "$(cat "$AGENT_BUS_DIR/fluree-token")" | cmp -s - /dev/fd/3; } 3<&0
    echo authenticated >> "$log"
    case "\${AUTH_CASE:-}" in
      retry) if grep -qx retry "$log"; then printf 200; else printf 401; fi ;;
      transport) printf 200; exit 7 ;;
      *) printf 200 ;;
    esac ;;
  *) exit 92 ;;
esac`
  );
  for (const name of ["fluree", "ssh", "scp"])
    await executable(
      join(tools, name),
      `printf '${name} %s\\n' "$*" >> ${quote(toolLog)}\nexit 91`
    );
  const bunA = join(root, "bun A's & <runtime>");
  const bunB = join(root, "bun B's & <runtime>");
  for (const [path, identity] of [
    [bunA, "A"],
    [bunB, "B"],
  ])
    await executable(
      path!,
      `export BINDING_RUNTIME=${identity} BINDING_RUNTIME_PATH="$0"\nexec ${quote(process.execPath)} "$@"`
    );
  for (const dir of [tools, join(home, ".local/bin"), join(home, ".bun/bin")])
    await executable(join(dir, "bun"), 'echo "PATH decoy Bun ran" >&2\nexit 93');
  const env = {
    HOME: home,
    TMPDIR: root,
    PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`,
    AGENT_BUS_REPO: repo,
    AGENT_BUS_DIR: bus,
    AGENT_BUS_LABEL: label,
    AGENT_BUS_PORT: "47891",
    AGENT_BUS_FLUREE_PORT: "47890",
  };
  return {
    root,
    home,
    repo,
    bus,
    agents,
    launcher,
    entry,
    label,
    toolLog,
    bunA,
    bunB,
    tools,
    env,
    plist: join(agents, `${label}.plist`),
    releases: join(home, ".local/share/agent-bus/releases"),
    /** Seals a stand-in release built on Bun A in the default releases directory. */
    release: async (id: string, bun = bunA) => {
      scope.signal.throwIfAborted();
      return fakeRelease(join(home, ".local/share/agent-bus/releases"), id, bun);
    },
    install: (args = ["--runtime-only", "--bun", bunA], extra = {}) =>
      command(["/bin/sh", installer, ...args], { ...env, ...extra }, root),
    dispose,
  };
}

async function snapshot(root: string): Promise<unknown[]> {
  const entries: unknown[] = [];
  async function visit(path: string) {
    const stat = await lstat(path);
    // Only a regular file is read: reading a FIFO would wait for a writer.
    const kind = stat.isDirectory()
      ? "dir"
      : stat.isSymbolicLink()
        ? "link"
        : stat.isFile()
          ? "file"
          : "other";
    entries.push([
      path.slice(root.length),
      kind,
      stat.mode,
      stat.mtimeMs,
      kind === "link"
        ? await readlink(path)
        : kind === "file"
          ? (await readFile(path)).toString("base64")
          : null,
    ]);
    if (kind === "dir")
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
  }
  await visit(root);
  return entries;
}

test("runtime-only adopts the old source link without touching source, credentials or other jobs", async () => {
  const f = await fixture();
  try {
    await symlink(join(f.repo, "src/bin.ts"), f.launcher);
    const sourceBefore = await snapshot(f.repo);
    const stateBefore = await snapshot(f.bus);
    const otherJobsBefore = await Promise.all(
      ["fluree", "tunnel"].map((suffix) => snapshot(join(f.agents, `${f.label}.${suffix}.plist`)))
    );
    const result = await f.install();
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect((await lstat(f.launcher)).isSymbolicLink()).toBe(false);
    expect((await lstat(f.launcher)).mode & 0o777).toBe(0o755);
    expect(await snapshot(f.repo)).toEqual(sourceBefore);
    expect(await snapshot(f.bus)).toEqual(stateBefore);
    expect(
      await Promise.all(
        ["fluree", "tunnel"].map((suffix) => snapshot(join(f.agents, `${f.label}.${suffix}.plist`)))
      )
    ).toEqual(otherJobsBefore);
    const calls = (await readFile(f.toolLog, "utf8")).trim().split("\n");
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatch(new RegExp(`^launchctl bootout gui/\\d+/${f.label}$`));
    expect(calls[1]).toMatch(new RegExp(`^launchctl print gui/\\d+/${f.label}$`));
    expect(calls[2]).toBe(`launchctl bootstrap gui/${process.getuid?.()} ${f.plist}`);
    expect(calls[3]).toBe("curl -fsS http://127.0.0.1:47891/health");
  } finally {
    await f.dispose();
  }
});

test(
  "runtime-only follows the same checkout across entry changes in either direction",
  async () => {
    const f = await fixture();
    try {
      const old = join(f.repo, "src/bin.ts");
      await mkdir(join(f.repo, "src"));
      const manifest = join(f.repo, "package.json");
      const current = await readFile(manifest, "utf8");
      let previous = f.entry;
      for (const entry of [old, f.entry, old]) {
        renameSync(previous, entry);
        await writeFile(manifest, entry === old ? current.replace("apps/agent-bus/", "") : current);
        expect(join(f.repo, sourceEntry(f.repo))).toBe(entry);
        expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
        expect(await readFile(f.launcher, "utf8")).toContain(quote(entry));
        const probe = await command(
          [f.launcher, "--help"],
          { HOME: f.home, PATH: "/usr/bin:/bin" },
          f.bus
        );
        expect(probe.exitCode).toBe(0);
        expect(JSON.parse(probe.stdout)).toEqual({ runtime: "A", args: ["--help"], dotenv: null });
        previous = entry;
      }
      const release = await f.release("1.0.0-aaaaaaaaaaaa");
      expect(await f.install(releaseArgs(release))).toMatchObject({ exitCode: 0 });
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(release.dir, release.bun));
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test("installer and builder refuse ambiguous or undeclared source before activation", async () => {
  const f = await fixture();
  try {
    const old = join(f.repo, "src/bin.ts");
    await mkdir(join(f.repo, "src"));
    cpSync(f.entry, old);
    for (const [missing, reason] of [
      [undefined, "ambiguous source entry"],
      [f.entry, "Source entry disagrees with the agent-bus package bin"],
      [old, "expected a regular source entry"],
    ] as const) {
      if (missing) await rm(missing);
      const before = await snapshot(f.root);
      expect(() => sourceEntry(f.repo)).toThrow("matching agent-bus source entry");
      const result = await f.install();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain(reason);
      expect(await snapshot(f.root)).toEqual(before);
    }
  } finally {
    await f.dispose();
  }
});

test("launcher and real plugin hook use the explicit runtime under env-i and ignore dotenv", async () => {
  const f = await fixture();
  try {
    expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
    for (const [args, expectedArgs] of [
      [
        [f.launcher, "--help", "a b'c & <d>"],
        ["--help", "a b'c & <d>"],
      ],
      [["/bin/sh", "-c", hookCommand], ["claude-wake"]],
    ]) {
      const result = await command(args!, { HOME: f.home, PATH: "/usr/bin:/bin" }, f.bus, "{}\n");
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toEqual({ runtime: "A", args: expectedArgs, dotenv: null });
    }
  } finally {
    await f.dispose();
  }
});

test("Codex inline hooks use the upstream hooks-file envelope", () => {
  // codex rust-v0.165.0-alpha.1.2, core-plugins/src/loader_tests.rs:
  // load_plugin_hooks_supports_inline_manifest_hooks. This is not a native loader test.
  const hooksFile = { hooks: { SessionStart: expect.any(Array) } };
  const pr42EventMap = codexManifest.hooks.hooks;
  expect(codexManifest.hooks).toEqual(hooksFile);
  expect(pr42EventMap).not.toEqual(hooksFile);
});

test("both actual compact manifest commands use the managed runtime without changing async wake declarations", async () => {
  const f = await fixture();
  try {
    expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
    expect(manifest.hooks.Stop[0].hooks[0].command).toBe(hookCommand);
    expect(manifest.hooks.StopFailure[0].hooks[0].command).toBe(hookCommand);
    for (const [runtime, events] of [
      ["claude", manifest.hooks],
      ["codex", codexManifest.hooks.hooks],
    ] as const) {
      const group = events.SessionStart.find(
        (group: { matcher?: string }) => group.matcher !== undefined
      );
      const hook = group.hooks[0];
      expect(hook.type).toBe("command");
      expect(hook.async).toBeUndefined();
      expect(hook.asyncRewake).toBeUndefined();
      expect(new RegExp(group.matcher).test("compact")).toBe(true);
      expect(new RegExp(group.matcher).test("resume")).toBe(false);
      expect(hook.timeout).toBe(5);
      const result = await command(
        ["/bin/sh", "-c", hook.command],
        { HOME: f.home, PATH: "/usr/bin:/bin" },
        f.bus,
        "{}\n"
      );
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toEqual({
        runtime: "A",
        args: ["compact-context", "--runtime", runtime],
        dotenv: null,
      });
    }
  } finally {
    await f.dispose();
  }
});

test.each([
  [
    "Claude SessionStart compact",
    manifest.hooks.SessionStart[0].hooks[0].command,
    ["compact-context", "--runtime", "claude"],
  ],
  ["Claude SessionStart wake", hookCommand, ["claude-wake"]],
  ["Claude Stop", manifest.hooks.Stop[0].hooks[0].command, ["claude-wake"]],
  ["Claude StopFailure", manifest.hooks.StopFailure[0].hooks[0].command, ["claude-wake"]],
  [
    "Codex SessionStart compact",
    codexManifest.hooks.hooks.SessionStart[0].hooks[0].command,
    ["compact-context", "--runtime", "codex"],
  ],
] as const)("native hook %s respects launcher availability", async (_event, hook, expectedArgs) => {
  const f = await fixture();
  try {
    const runHook = () => command(["/bin/sh", "-c", hook], f.env, f.bus, "{}\n");
    const silentSuccess = { exitCode: 0, stdout: "", stderr: "" };
    await executable(join(f.tools, "agent-bus"), 'echo "unexpected PATH lookup" >&2\nexit 92');
    expect(await runHook()).toEqual(silentSuccess);

    await mkdir(f.launcher);
    expect(await runHook()).toEqual(silentSuccess);
    await rmdir(f.launcher);

    await executable(
      f.launcher,
      'printf "%s\\n" "$PATH" "$@"\necho "launcher failed" >&2\nexit 23'
    );
    chmodSync(f.launcher, 0o644);
    expect(await runHook()).toEqual(silentSuccess);

    chmodSync(f.launcher, 0o755);
    const childPath = `${f.home}/.local/bin:${f.home}/.bun/bin:${f.env.PATH}`;
    const launcherFailure = {
      exitCode: 23,
      stdout: `${[childPath, ...expectedArgs].join("\n")}\n`,
      stderr: "launcher failed\n",
    };
    expect(await runHook()).toEqual(launcherFailure);

    const launcherTarget = join(f.root, "executable launcher");
    renameSync(f.launcher, launcherTarget);
    await symlink(launcherTarget, f.launcher);
    expect(await runHook()).toEqual(launcherFailure);
  } finally {
    await f.dispose();
  }
});

test.skipIf(process.platform !== "darwin")(
  "independent plist parse names only the launcher and preserves XML-sensitive paths",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const result = await command(
        ["/usr/bin/plutil", "-convert", "json", "-o", "-", f.plist],
        { PATH: "/usr/bin:/bin" },
        f.root
      );
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      const plist = JSON.parse(result.stdout);
      expect(plist.ProgramArguments).toEqual([f.launcher, "serve"]);
      expect(plist.WorkingDirectory).toBe(f.bus);
      expect(plist.EnvironmentVariables).toEqual({
        HOME: f.home,
        AGENT_BUS_DIR: f.bus,
        AGENT_BUS_PORT: "47891",
      });
      expect(plist.StandardOutPath).toBe(join(f.bus, "agent-bus.log"));
      expect(plist.StandardErrorPath).toBe(join(f.bus, "agent-bus.log"));
      const served = await command(
        plist.ProgramArguments,
        { HOME: f.home, PATH: "/usr/bin:/bin" },
        f.bus
      );
      expect(served).toMatchObject({ exitCode: 0, stderr: "" });
      expect(JSON.parse(served.stdout)).toEqual({ runtime: "A", args: ["serve"], dotenv: null });
    } finally {
      await f.dispose();
    }
  }
);

test(
  "managed update is idempotent and explicit upgrade then rollback reproduces the first binding",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const first = await Promise.all([readFile(f.launcher, "utf8"), readFile(f.plist, "utf8")]);
      const calls = await readFile(f.toolLog, "utf8");
      await writeFile(f.toolLog, "");
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await Promise.all([readFile(f.launcher, "utf8"), readFile(f.plist, "utf8")])).toEqual(
        first
      );
      expect(await readFile(f.toolLog, "utf8")).toBe(calls);
      expect(await f.install(["--bun", f.bunB, "--runtime-only"])).toMatchObject({
        exitCode: 0,
        stderr: "",
      });
      const selected = await command([f.launcher, "--help"], { HOME: f.home, PATH: "/bin" }, f.bus);
      expect(JSON.parse(selected.stdout).runtime).toBe("B");
      expect(await f.install(["--runtime-only", "--bun", f.bunA])).toMatchObject({
        exitCode: 0,
        stderr: "",
      });
      expect(await Promise.all([readFile(f.launcher, "utf8"), readFile(f.plist, "utf8")])).toEqual(
        first
      );
      expect(await readFile(f.toolLog, "utf8")).not.toMatch(/fluree|tunnel|scp|ssh/);
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "full install initializes identity before first config, including after an interrupted attempt",
  async () => {
    const f = await fixture();
    try {
      const config = join(f.bus, "config.json");
      const identity = join(f.bus, "installation-id");
      // A first install: the fixture's established identity is not there yet.
      await rm(config);
      await rm(identity);
      // Stub only the CLI command; installation.test.ts exercises its actual file behavior.
      await writeFile(
        f.entry,
        `import { readFile, writeFile } from "node:fs/promises";
if (process.argv[2] === "initialize-installation") {
  const file = process.env.AGENT_BUS_DIR + "/installation-id";
  await writeFile(process.env.AGENT_BUS_DIR + "/initialize-args.json", JSON.stringify(process.argv.slice(3)));
  await writeFile(process.env.AGENT_BUS_DIR + "/initialize-order.json", JSON.stringify(await readFile(${JSON.stringify(f.toolLog)}, "utf8")));
  try { await writeFile(file, crypto.randomUUID(), { flag: "wx" }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (process.env.FAIL_INITIALIZE === "1") process.exit(42);
} else if (process.argv.slice(2).join(" ") === "verify-serve-binding --allow-first-create") {
  console.log("first-create-reservation-v1");
}
`
      );

      expect(await f.install(["--bun", f.bunA], { FAIL_INITIALIZE: "1" })).toMatchObject({
        exitCode: 42,
      });
      expect(await Bun.file(config).exists()).toBe(false);
      expect(await Bun.file(f.plist).exists()).toBe(false);
      expect(JSON.parse(await readFile(join(f.bus, "initialize-args.json"), "utf8"))).toEqual([
        "--fluree-url",
        "http://127.0.0.1:47890",
        "--fluree-ledger",
        "agent-bus:main",
      ]);
      expect(JSON.parse(await readFile(join(f.bus, "initialize-order.json"), "utf8"))).toBe("");
      const first = await readFile(identity, "utf8");

      expect(await f.install(["--bun", f.bunA])).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await Bun.file(config).exists()).toBe(true);
      expect(await readFile(identity, "utf8")).toBe(first);

      await rm(identity);
      const missingIdentity = await f.install(["--bun", f.bunA], { FAIL_INITIALIZE: "1" });
      expect(missingIdentity.exitCode).toBe(1);
      expect(missingIdentity.stderr).toContain(
        "owned serve LaunchAgent requires its original valid installation-id"
      );
      expect((await f.install(undefined, { FAIL_INITIALIZE: "1" })).stderr).toContain(
        "No valid installation-id"
      );
      expect(await Bun.file(identity).exists()).toBe(false);

      // The real initializer refuses creating an identity in a non-empty old state root.
      await rm(f.plist);
      await rm(f.launcher);
      await rm(config);
      await mkdir(join(f.bus, "fluree-cursors"));
      await writeFile(f.toolLog, "");
      const partial = await f.install(["--bun", f.bunA], {
        AGENT_BUS_REPO: resolve(import.meta.dir, ".."),
      });
      expect(partial.exitCode).toBe(1);
      expect(partial.stderr).toContain("bootstrap evidence is incomplete or invalid");
      expect(await readFile(f.toolLog, "utf8")).toBe("");
      expect(await Bun.file(config).exists()).toBe(false);
      expect(await Bun.file(identity).exists()).toBe(false);
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test.skipIf(process.platform !== "darwin")(
  "a retained owned serve job prevents full installation into its missing state root",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      await rm(f.bus, { recursive: true });
      await writeFile(f.toolLog, "");
      const before = await snapshot(f.root);
      for (const args of [
        ["--bun", f.bunA],
        ["--remote", "fixture-host", "--bun", f.bunA],
      ]) {
        const result = await f.install(args, { AGENT_BUS_PORT: "47895" });
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain(
          "owned serve LaunchAgent refers to a missing installation root"
        );
        expect(await snapshot(f.root)).toEqual(before);
        expect(await readFile(f.toolLog, "utf8")).toBe("");
      }

      // A job relying on launchd's HOME default names the default root too.
      await writeJob(f.plist, {
        Label: f.label,
        ProgramArguments: [f.launcher, "serve"],
        EnvironmentVariables: { HOME: f.home },
      });
      const defaultRoot = join(f.home, ".agent-bus");
      const defaultBefore = await snapshot(f.root);
      const result = await f.install(["--bun", f.bunA], { AGENT_BUS_DIR: "" });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        "owned serve LaunchAgent refers to a missing installation root"
      );
      expect(existsSync(defaultRoot)).toBe(false);
      expect(await snapshot(f.root)).toEqual(defaultBefore);
    } finally {
      await f.dispose();
    }
  }
);

test.skipIf(process.platform !== "darwin")(
  "a retained owned job refuses an empty root or missing, invalid or linked identity before writes",
  async () => {
    for (const kind of [
      "empty-root",
      "missing-identity",
      "empty-identity",
      "invalid-identity",
      "identity-directory",
      "identity-link",
      "broken-identity-link",
      "root-link",
    ]) {
      const f = await fixture();
      try {
        expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
        await writeFile(
          f.entry,
          `if (process.argv[2] === "initialize-installation") { console.log("initializer reached"); process.exit(42); }\n`
        );
        const identity = join(f.bus, "installation-id");
        if (kind === "empty-root") {
          await rm(f.bus, { recursive: true });
          await mkdir(f.bus);
        } else if (kind === "root-link") {
          const target = join(f.root, "linked-state-target");
          renameSync(f.bus, target);
          await symlink(target, f.bus);
        } else {
          await rm(identity);
          if (kind === "empty-identity") await writeFile(identity, "");
          if (kind === "invalid-identity") await writeFile(identity, `${IDENTITY}\nextra`);
          if (kind === "identity-directory") await mkdir(identity);
          if (kind === "identity-link") {
            const target = join(f.root, "linked-identity-target");
            await writeFile(target, `${IDENTITY}\n`);
            await symlink(target, identity);
          }
          if (kind === "broken-identity-link")
            await symlink(join(f.root, "missing-identity"), identity);
        }
        await writeFile(f.toolLog, "");
        const before = await snapshot(f.root);
        for (const args of [
          ["--bun", f.bunA],
          ["--remote", "fixture-host", "--bun", f.bunA],
        ]) {
          const result = await f.install(args, { AGENT_BUS_PORT: "47895" });
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain(
            kind === "root-link"
              ? "owned serve LaunchAgent refers to an unsafe installation root"
              : "owned serve LaunchAgent requires its original valid installation-id"
          );
          expect(result.stdout).not.toContain("initializer reached");
          expect(await snapshot(f.root)).toEqual(before);
          expect(await readFile(f.toolLog, "utf8")).toBe("");
        }
      } finally {
        await f.dispose();
      }
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test.skipIf(process.platform !== "darwin")(
  "a retained owned job refuses a missing config even with its original identity",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      await writeFile(
        f.entry,
        `if (process.argv[2] === "initialize-installation") { console.log("initializer reached"); process.exit(42); }\n`
      );
      await rm(join(f.bus, "config.json"));
      const identity = await readFile(join(f.bus, "installation-id"));
      await writeFile(f.toolLog, "");
      for (const args of [
        ["--bun", f.bunA],
        ["--remote", "fixture-host", "--bun", f.bunA],
      ]) {
        const result = await f.install(args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("missing its configuration");
        expect(result.stdout).not.toContain("initializer reached");
        expect(await readFile(join(f.bus, "installation-id"))).toEqual(identity);
        expect(await readFile(f.toolLog, "utf8")).toBe("");
      }
    } finally {
      await f.dispose();
    }
  }
);

for (const kind of [
  "launcher",
  "label",
  "other-root",
  "extra-args",
  "program",
  "malformed",
  "directory",
  "symlink",
  "broken-link",
]) {
  test.skipIf(process.platform !== "darwin")(
    `same-label job refuses before initializing an absent or empty root: ${kind}`,
    async () => {
      const f = await fixture();
      try {
        await writeFile(
          f.entry,
          `if (process.argv[2] === "initialize-installation") { console.log("initializer reached"); process.exit(42); }\n`
        );
        const job = {
          Label: kind === "label" ? "another.label" : f.label,
          ProgramArguments: [
            kind === "launcher" ? join(f.root, "foreign") : f.launcher,
            "serve",
            ...(kind === "extra-args" ? ["--other"] : []),
          ],
          ...(kind === "program" ? { Program: join(f.root, "foreign") } : {}),
          EnvironmentVariables: {
            AGENT_BUS_DIR: kind === "other-root" ? join(f.root, "other") : f.bus,
          },
        };
        if (kind === "malformed") {
          await writeFile(f.plist, "not a plist\n");
        } else if (kind === "directory") {
          await mkdir(f.plist);
        } else if (kind === "broken-link") {
          await symlink(join(f.root, "missing-plist"), f.plist);
        } else if (kind === "symlink") {
          const target = join(f.root, "foreign-link-target.plist");
          await writeJob(target, job);
          await symlink(target, f.plist);
        } else {
          await writeJob(f.plist, job);
        }
        await rm(f.bus, { recursive: true });
        if (kind === "malformed" || kind === "symlink") await mkdir(f.bus);
        const before = await snapshot(f.root);
        for (const args of [
          ["--bun", f.bunA],
          ["--remote", "fixture-host", "--bun", f.bunA],
        ]) {
          const result = await f.install(args);
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("cannot be attributed to the exact requested state root");
          expect(result.stderr).not.toContain("requires its original valid installation-id");
          expect(result.stdout).not.toContain("initializer reached");
          expect(await snapshot(f.root)).toEqual(before);
          expect(await readFile(f.toolLog, "utf8")).toBe("");
        }
      } finally {
        await f.dispose();
      }
    }
  );
}

test.skipIf(process.platform !== "darwin")(
  "an unreadable same-label plist refuses before initializing a missing root",
  async () => {
    const f = await fixture();
    try {
      await writeFile(
        f.entry,
        `if (process.argv[2] === "initialize-installation") { console.log("initializer reached"); process.exit(42); }\n`
      );
      await writeJob(f.plist, {
        Label: f.label,
        ProgramArguments: [f.launcher, "serve"],
        EnvironmentVariables: { AGENT_BUS_DIR: f.bus },
      });
      await rm(f.bus, { recursive: true });
      const before = await snapshot(f.root);
      const originalMode = (await lstat(f.plist)).mode & 0o777;
      chmodSync(f.plist, 0);
      for (const args of [
        ["--bun", f.bunA],
        ["--remote", "fixture-host", "--bun", f.bunA],
      ]) {
        const result = await f.install(args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("cannot be attributed to the exact requested state root");
        expect(result.stdout).not.toContain("initializer reached");
        expect((await lstat(f.plist)).mode & 0o777).toBe(0);
        expect(existsSync(f.bus)).toBe(false);
        expect(await readFile(f.toolLog, "utf8")).toBe("");
      }
      chmodSync(f.plist, originalMode);
      expect(await snapshot(f.root)).toEqual(before);
    } finally {
      await f.dispose();
    }
  }
);

test.skipIf(process.platform !== "darwin")(
  "same-label jobs cannot be rebound through dot, slash or symlink aliases of their state root",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      await writeFile(
        f.entry,
        `if (process.argv[2] === "initialize-installation") { console.log("initializer reached"); process.exit(42); }\n`
      );
      await rm(f.bus, { recursive: true });
      await mkdir(f.bus);
      const alias = join(f.root, "state-alias");
      await symlink(f.bus, alias);
      await writeFile(f.toolLog, "");
      for (const requested of [`${f.bus}/.`, `${f.bus}/`, alias]) {
        const before = await snapshot(f.root);
        for (const args of [
          ["--bun", f.bunA],
          ["--remote", "fixture-host", "--bun", f.bunA],
        ]) {
          const result = await f.install(args, { AGENT_BUS_DIR: requested });
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("cannot be attributed to the exact requested state root");
          expect(result.stdout).not.toContain("initializer reached");
          expect(await snapshot(f.root)).toEqual(before);
          expect(await readFile(f.toolLog, "utf8")).toBe("");
        }
      }

      // Also refuse when the plist contains the alias and the request uses the real path.
      await writeJob(f.plist, {
        Label: f.label,
        ProgramArguments: [f.launcher, "serve"],
        EnvironmentVariables: { AGENT_BUS_DIR: alias },
      });
      const before = await snapshot(f.root);
      for (const args of [
        ["--bun", f.bunA],
        ["--remote", "fixture-host", "--bun", f.bunA],
      ]) {
        const result = await f.install(args);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("cannot be attributed to the exact requested state root");
        expect(result.stdout).not.toContain("initializer reached");
        expect(await snapshot(f.root)).toEqual(before);
      }
    } finally {
      await f.dispose();
    }
  }
);

test.skipIf(process.platform !== "darwin")(
  "an identical alias spelling still requires and preserves the original identity",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      await writeFile(
        f.entry,
        `if (process.argv[2] === "initialize-installation") { console.log("initializer reached"); process.exit(42); }\n`
      );
      await rm(f.bus, { recursive: true });
      await mkdir(f.bus);
      const homeAlias = join(f.root, "home-alias");
      await symlink(f.home, homeAlias);
      const paths = [`${f.bus}/.`, join(homeAlias, f.bus.slice(f.home.length + 1))];
      await writeFile(f.toolLog, "");
      for (const requested of paths) {
        await writeJob(f.plist, {
          Label: f.label,
          ProgramArguments: [f.launcher, "serve"],
          EnvironmentVariables: { AGENT_BUS_DIR: requested },
        });
        const missing = await snapshot(f.root);
        for (const args of [
          ["--bun", f.bunA],
          ["--remote", "fixture-host", "--bun", f.bunA],
        ]) {
          const result = await f.install(args, { AGENT_BUS_DIR: requested });
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("requires its original valid installation-id");
          expect(result.stdout).not.toContain("initializer reached");
          expect(await snapshot(f.root)).toEqual(missing);
        }
        const identity = join(f.bus, "installation-id");
        await writeFile(identity, `${IDENTITY}\n`);
        for (const args of [
          ["--bun", f.bunA],
          ["--remote", "fixture-host", "--bun", f.bunA],
        ]) {
          const result = await f.install(args, { AGENT_BUS_DIR: requested });
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain("missing its configuration");
          expect(result.stdout).not.toContain("initializer reached");
          expect(await readFile(identity, "utf8")).toBe(`${IDENTITY}\n`);
          expect(await readFile(f.toolLog, "utf8")).toBe("");
        }
        await rm(identity);
      }
    } finally {
      await f.dispose();
    }
  }
);

test.skipIf(process.platform !== "darwin")(
  "a differently named job does not prevent a genuine fresh installation",
  async () => {
    const f = await fixture();
    try {
      const other = join(f.agents, "other.agent-bus.plist");
      await writeJob(other, {
        Label: "other.agent-bus",
        ProgramArguments: [f.launcher, "serve"],
        EnvironmentVariables: { AGENT_BUS_DIR: join(f.root, "other-state") },
      });
      await writeFile(
        f.entry,
        `if (process.argv[2] === "initialize-installation") { console.log("initializer reached"); process.exit(42); }\n`
      );
      await rm(f.bus, { recursive: true });
      const before = await snapshot(other);
      const result = await f.install(["--bun", f.bunA]);
      expect(result.exitCode).toBe(42);
      expect(result.stdout).toContain("initializer reached");
      expect(await snapshot(other)).toEqual(before);
      expect(await readFile(f.toolLog, "utf8")).toBe("");
    } finally {
      await f.dispose();
    }
  }
);

test("remote writer recovery requires the existing configuration and binding", async () => {
  const f = await fixture();
  const args = ["--remote", "fixture-host", "--bun", f.bunA];
  const original = await readFile(f.entry);
  const config = join(f.bus, "config.json");
  const saved = await readFile(config);
  await writeFile(f.entry, 'if (process.argv[2] === "verify-serve-binding") process.exit(1);');
  const before = await snapshot(f.root);
  expect((await f.install(args)).stderr).toContain("could not verify");
  expect(await snapshot(f.root)).toEqual(before);
  await writeFile(f.entry, original);
  await rm(config);
  const missing = await snapshot(f.root);
  expect((await f.install(args)).exitCode).toBe(1);
  expect(await snapshot(f.root)).toEqual(missing);

  await writeFile(config, saved);
  await executable(
    join(f.tools, "scp"),
    'for last; do :; done\nprintf "fixture.token.signature\\n" > "$last"'
  );
  expect(await f.install(args)).toMatchObject({ exitCode: 0, stderr: "" });
  expect(await readFile(config)).toEqual(saved);
  expect(await readFile(join(f.bus, "installation-id"), "utf8")).toBe(`${IDENTITY}\n`);
  const calls = await readFile(f.toolLog, "utf8");
  expect(calls).toContain(`${f.label}.tunnel.plist`);
  expect(calls).toContain(
    `anonymous\nauthenticated\nlaunchctl bootout gui/${process.getuid?.()}/${f.label}\n`
  );
});

for (const scenario of ["retry", "open", "transport"]) {
  test(`full install requires a 401/200 pair before starting serve: ${scenario}`, async () => {
    const f = await fixture();
    try {
      // Stop the open-server test at its first retry instead of waiting through all 75 probes.
      await executable(
        join(f.tools, "sleep"),
        `echo retry >> ${quote(f.toolLog)}
[ "$AUTH_CASE" != open ] || exit 73`
      );
      const result = await f.install(["--bun", f.bunA], {
        AUTH_CASE: scenario,
        probe_token: "inherited",
      });
      const writer = `launchctl bootstrap gui/${process.getuid?.()} ${f.plist}`;
      const health = "curl -fsS http://127.0.0.1:47891/health";
      const calls = (await readFile(f.toolLog, "utf8")).trim().split("\n");
      const steps = calls.filter((call) =>
        ["anonymous", "authenticated", "retry", writer, health].includes(call)
      );
      const pair = ["anonymous", "authenticated"];
      if (scenario === "retry") {
        expect(result.exitCode).toBe(0);
        expect(steps).toEqual([...pair, "retry", ...pair, writer, health]);
      } else {
        expect(result.exitCode).toBe(scenario === "transport" ? 7 : 73);
        expect(steps).toEqual(scenario === "transport" ? pair : [...pair, "retry"]);
        expect(existsSync(f.launcher)).toBe(false);
        expect(existsSync(f.plist)).toBe(false);
      }
    } finally {
      await f.dispose();
    }
  });
}

test(
  "full install adopts a managed launcher and uses the same binding, with optional PATH selection",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await f.install(["--bun", f.bunB])).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.launcher, "utf8")).toContain(quote(f.bunB));
      await rm(join(f.tools, "bun"));
      await symlink(f.bunA, join(f.tools, "bun"));
      expect(await f.install([])).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.launcher, "utf8")).toContain(quote(f.bunA));
      await rm(join(f.tools, "bun"));
      await symlink(f.bunB, join(f.tools, "bun"));
      const selected = await command([f.launcher, "--help"], { HOME: f.home, PATH: "/bin" }, f.bus);
      expect(JSON.parse(selected.stdout).runtime).toBe("A");
      expect(await readFile(f.plist, "utf8")).not.toContain("--no-env-file");
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

for (const kind of [
  "file",
  "marker-only",
  "changed-managed",
  "foreign-link",
  "broken-link",
  "other-checkout",
  "directory",
]) {
  test(`refuses ${kind} launcher before any write or service operation`, async () => {
    const f = await fixture();
    try {
      if (kind === "file") await writeFile(f.launcher, "foreign executable\n");
      if (kind === "marker-only")
        await writeFile(
          f.launcher,
          "#!/bin/sh\n# agent-bus managed runtime launcher v1\necho foreign\n"
        );
      if (kind === "changed-managed") {
        expect(await f.install()).toMatchObject({ exitCode: 0 });
        await writeFile(f.launcher, `${await readFile(f.launcher, "utf8")}echo foreign\n`);
        await writeFile(f.toolLog, "");
      }
      if (kind === "foreign-link") await symlink(join(f.bus, "config.json"), f.launcher);
      if (kind === "broken-link") await symlink(join(f.root, "missing"), f.launcher);
      if (kind === "other-checkout")
        await symlink(join(f.root, "other/apps/agent-bus/src/bin.ts"), f.launcher);
      if (kind === "directory") await mkdir(f.launcher);
      const before = await snapshot(f.root);
      const result = await f.install();
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Refusing foreign launcher");
      expect(await snapshot(f.root)).toEqual(before);
    } finally {
      await f.dispose();
    }
  });
}

test("invalid arguments, missing or unusable Bun, and mismatched source pins refuse before writes", async () => {
  const f = await fixture();
  try {
    const unusable = join(f.root, "unusable-bun");
    await writeFile(unusable, "not executable\n");
    const broken = join(f.root, "broken-bun");
    await executable(broken, "exit 92");
    const cases = [
      ["--unknown"],
      ["--help", "--unknown"],
      ["--remote"],
      ["--bun"],
      ["--bun", "relative"],
      ["--runtime-only"],
      ["--runtime-only", "--remote", "host", "--bun", f.bunA],
      ["--runtime-only", "--bun", f.bunA, "--bun", f.bunB],
      ["--runtime-only", "--runtime-only", "--bun", f.bunA],
      ["--runtime-only", "--bun", join(f.root, "missing-bun")],
      ["--runtime-only", "--bun", unusable],
      ["--runtime-only", "--bun", broken],
      ["--runtime-only", "--bun", "/usr/bin/true"],
    ];
    for (const args of cases) {
      const before = await snapshot(f.root);
      const result = await f.install(args);
      expect(result.exitCode).not.toBe(0);
      expect(await snapshot(f.root)).toEqual(before);
    }
    const noBunBefore = await snapshot(f.root);
    const noBun = await f.install([], { PATH: "" });
    expect(noBun.exitCode).not.toBe(0);
    expect(noBun.stderr).toContain("bun is not on PATH; supply --bun");
    expect(await snapshot(f.root)).toEqual(noBunBefore);
    await writeFile(
      join(f.repo, "package.json"),
      JSON.stringify({ engines: { bun: "0.0.1" }, packageManager: "bun@0.0.1" })
    );
    const before = await snapshot(f.root);
    const result = await f.install();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("does not match source pin 0.0.1");
    expect(await snapshot(f.root)).toEqual(before);
  } finally {
    await f.dispose();
  }
});

test("a source that cannot run refuses before touching an existing launcher or jobs", async () => {
  const f = await fixture();
  try {
    await symlink(f.entry, f.launcher);
    await writeFile(f.entry, 'throw new Error("source preflight failed");\n');
    const before = await snapshot(f.root);
    const result = await f.install();
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Selected runtime cannot run");
    expect(await snapshot(f.root)).toEqual(before);
  } finally {
    await f.dispose();
  }
});

test.each([
  ["absent on first install", 0, 113],
  ["unloaded on the final poll", 50, 113],
  ["inspection failed during replacement", 1, 5],
  ["still loaded at the deadline", 50, 0],
] as const)("launchd replacement — %s", async (_scenario, loaded, last) => {
  const f = await fixture();
  try {
    // Advance the simulated job only when the installer waits. Bootstrap and
    // the fixture's health probe would both succeed even over the old job.
    const waits = join(f.root, "waits");
    await writeFile(waits, "");
    await executable(join(f.tools, "sleep"), `echo wait >> ${quote(waits)}`);
    await executable(
      join(f.tools, "launchctl"),
      `printf 'launchctl %s\\n' "$*" >> ${quote(f.toolLog)}
case "$1" in
  bootout) exit ${loaded === 0 ? 113 : 0} ;;
  print)
    [ "$(wc -l < ${quote(waits)})" -ge ${loaded} ] || exit 0
    exit ${last} ;;
  bootstrap) exit 0 ;;
  *) exit 91 ;;
esac`
    );
    const result = await f.install();
    const calls = (await readFile(f.toolLog, "utf8")).trim().split("\n");
    const domain = `gui/${process.getuid?.()}`;
    const job = `${domain}/${f.label}`;
    expect(calls.shift()).toBe(`launchctl bootout ${job}`);
    expect(calls.splice(0, loaded + 1)).toEqual(
      Array.from({ length: loaded + 1 }, () => `launchctl print ${job}`)
    );
    if (last === 113) {
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(calls).toEqual([
        `launchctl bootstrap ${domain} ${f.plist}`,
        "curl -fsS http://127.0.0.1:47891/health",
      ]);
    } else {
      expect(calls).toEqual([]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(f.label);
      expect(result.stderr).toContain(last === 0 ? "timeout" : "exit 5");
    }
  } finally {
    await f.dispose();
  }
});

test("failed launchd activation leaves a coherent binding that the same updater can recover", async () => {
  const f = await fixture();
  try {
    const failed = await f.install(undefined, { FAIL_BOOTSTRAP: "1" });
    expect(failed.exitCode).not.toBe(0);
    expect(await readFile(f.launcher, "utf8")).toContain(quote(f.bunA));
    expect(await readFile(f.plist, "utf8")).toContain("<string>serve</string>");
    expect(
      (await readdir(join(f.home, ".local/bin"))).filter((name) => name.includes(".tmp."))
    ).toEqual([]);
    expect((await readdir(f.agents)).filter((name) => name.includes(".tmp."))).toEqual([]);
    expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
  } finally {
    await f.dispose();
  }
});

const header =
  "Active Internet connections (including servers)\nProto Recv-Q Send-Q  Local Address  Foreign Address  (state)   \n";
const clear = `${header}tcp46 0 0 *.4789 *.* LISTEN\ntcp4 0 0 127.0.0.1.40000 127.0.0.1.47891 ESTABLISHED\ntcp6 0 0 ::1.47891 ::1.40000 TIME_WAIT\n`;

async function tcpProbe(f: Awaited<ReturnType<typeof fixture>>) {
  const checks = join(f.root, "inspections");
  await executable(
    join(f.root, "tcp"),
    `[ "$*" = "-anl -p tcp" ] && [ "$LC_ALL" = C ] || exit 93
echo check >> inspections
if [ "$(wc -l < inspections)" -eq "$STEP" ]; then
  printf '%s' "$TABLE"
  [ -z "$DIAGNOSTIC" ] || echo "$DIAGNOSTIC" >&2
  exit "$STATUS"
fi
printf '%s' "$CLEAR"`
  );
  return async (args: string[], step = 0, table = clear, status = 0, diagnostic = "") => {
    await writeFile(checks, "");
    const outcome = await command(
      args,
      {
        ...f.env,
        STEP: String(step),
        TABLE: table,
        STATUS: String(status),
        CLEAR: clear,
        DIAGNOSTIC: diagnostic,
      },
      f.root
    );
    if (step) expect(await readFile(checks, "utf8")).toBe("check\n".repeat(step));
    return outcome;
  };
}

test("held_port_state distinguishes clear and busy tables from incomplete or uncertain output", async () => {
  const f = await fixture();
  try {
    const probe = await tcpProbe(f);
    // Run the installer's whole function, including command substitution and exit handling.
    const source = await readFile(installer, "utf8");
    const functions = source.match(/^held_port_state\(\) \{\n[\s\S]*?^\}$/gm);
    expect(functions).toHaveLength(1);
    const fn = functions![0]!;
    expect(fn).toContain("/usr/sbin/netstat ");
    const script = `${fn.replace("/usr/sbin/netstat ", "./tcp ")}
bus_port="$AGENT_BUS_PORT"
held_port_state`;
    const args = ["/bin/sh", "-eu", "-c", script];
    expect(await probe(args, 1)).toEqual({ exitCode: 0, stdout: "clear\n", stderr: "" });
    expect(await probe(args, 1, clear + "tcp46 0 0 *.47891 *.* LISTEN\n")).toEqual({
      exitCode: 0,
      stdout: "busy\n",
      stderr: "",
    });
    for (const [reason, table, status] of [
      ["empty", ""],
      ["header only", header],
      ["truncated last line", clear.trimEnd()],
      ["broken endpoints", header + "tcp4 0 0 broken broken ESTABLISHED\n"],
      ["invalid host", clear + "tcp6 0 0 bad.12 *.* LISTEN\n"],
      ["netstat failed", clear, 1],
      ["unknown state", clear + "tcp4 0 0 *.47891 *.* UNKNOWN\n"],
      ["invalid port", clear + "tcp6 0 0 ::1.invalid *.* LISTEN\n"],
    ] as const) {
      expect(await probe(args, 1, table, status), reason).toEqual({
        exitCode: 1,
        stdout: "",
        stderr: "",
      });
    }
  } finally {
    await f.dispose();
  }
});

async function inspectionFixture(f: Awaited<ReturnType<typeof fixture>>) {
  // Only redirect the absolute inspection commands in this temporary copy.
  // The release rehearsal uses the unmodified installer and real Darwin sockets.
  const source = await readFile(installer, "utf8");
  expect(source.match(/\/bin\/launchctl /g)).toHaveLength(3);
  expect(source.match(/\/usr\/sbin\/netstat /g)).toHaveLength(1);
  expect(source.match(/\/usr\/bin\/cmp /g)).toHaveLength(1);
  const copy = join(f.root, "inspection.sh");
  await writeFile(
    copy,
    source
      .replaceAll("/bin/launchctl ", "./inspect-job ")
      .replace("/usr/sbin/netstat ", "./tcp ")
      .replace("/usr/bin/cmp ", "./compare ")
  );
  return copy;
}

async function prepareHeldBinding(f: Awaited<ReturnType<typeof fixture>>) {
  expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
  const a = await f.release("1.0.0-aaaaaaaaaaaa");
  const b = await f.release("1.0.0-bbbbbbbbbbbb", f.bunB);
  const plist = await readFile(f.plist);
  const state = await snapshot(f.bus);
  const bindings = join(f.home, ".local/share/agent-bus/bindings");
  const probe = await tcpProbe(f);
  const copy = await inspectionFixture(f);
  await executable(
    join(f.root, "compare"),
    '[ ! -f fail-compare ] || exit 2\nexec /usr/bin/cmp "$@"'
  );
  await executable(
    join(f.root, "inspect-job"),
    `case "$1" in
  print-disabled)
    if [ -f enable-late ] && [ "$(wc -l < inspections)" -eq 2 ]; then
      echo '"${f.label}" => enabled'
    else
      echo '"${f.label}" => disabled'
    fi ;;
  print) printf 'Bad request.\nCould not find service "%s" in domain for user gui: %s\n' '${f.label}' "$(id -u)" >&2; exit 113 ;;
  *) exit 92 ;;
esac`
  );
  const held = (target: typeof a, role?: Role, step = 0, table = clear, diagnostic = "") =>
    probe(
      ["/bin/sh", copy, ...releaseArgs(target, role), "--bind-only"],
      step,
      table,
      0,
      diagnostic
    );
  expect(await held(a)).toMatchObject({ exitCode: 0, stderr: "" });
  // Creating and removing a pending witness can change the directory mtime.
  const witnesses = async () => (await snapshot(bindings)).slice(1);
  const before = await witnesses();
  const expectUnchangedState = async () => {
    expect(await readFile(f.plist)).toEqual(plist);
    expect(await snapshot(f.bus)).toEqual(state);
  };
  const directory = await lstat(bindings);
  const files = await readdir(join(f.home, ".local/bin"));
  const inode = (await lstat(f.launcher)).ino;
  const expectRefusalCleanup = async () => {
    expect(await witnesses()).toEqual(before);
    expect((await lstat(bindings)).mode).toBe(directory.mode);
    expect((await lstat(f.launcher)).ino).toBe(inode);
    expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(a.dir, a.bun));
    expect(await readdir(join(f.home, ".local/bin"))).toEqual(files);
    await expectUnchangedState();
  };
  return { a, b, bindings, held, witnesses, before, expectUnchangedState, expectRefusalCleanup };
}

test(
  "held binding refuses a failed launcher comparison or an unsafe TCP table at any stage",
  async () => {
    const f = await fixture();
    try {
      const { a, b, held, expectRefusalCleanup } = await prepareHeldBinding(f);
      const failCompare = join(f.root, "fail-compare");
      await writeFile(failCompare, "");
      expect(await held(a)).toMatchObject({
        exitCode: 1,
        stderr: "Cannot compare the staged launcher during held binding\n",
      });
      await expectRefusalCleanup();
      unlinkSync(failCompare);
      const busy = "The serve port has a listener";
      const unknown = "Cannot verify the TCP listener table";
      const cases = [
        [1, clear + "tcp4 0 0 127.0.0.1.47891 *.* LISTEN\n", busy],
        [2, clear + "tcp6 0 0 fe80::1%en0.47891 *.* LISTEN\n", busy],
        [3, clear + "tcp46 0 0 *.47891 *.* LISTEN\n", busy],
        [3, clear, unknown, "Some tcp sockets may have been created."],
      ] as const;
      for (const [step, table, reason, diagnostic] of cases) {
        const stage = ["preflight", "staging", "replacement"][step - 1];
        expect(await held(b, undefined, step, table, diagnostic)).toMatchObject({
          exitCode: 1,
          stderr: `${reason} during held binding (${stage})\n`,
        });
        await expectRefusalCleanup();
      }
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "held binding recovers from late refusals, replaces the launcher once and restores it",
  async () => {
    const f = await fixture();
    try {
      const {
        a,
        b,
        bindings,
        held,
        witnesses,
        before,
        expectUnchangedState,
        expectRefusalCleanup,
      } = await prepareHeldBinding(f);
      const checks = join(f.root, "inspections");
      const enable = join(f.root, "enable-late");
      await writeFile(enable, "");
      expect(await held(b)).toMatchObject({
        exitCode: 1,
        stderr: "The exact serve job is not positively disabled\n",
      });
      expect(await readFile(checks, "utf8")).toBe("check\ncheck\n");
      await expectRefusalCleanup();
      unlinkSync(enable);
      // Refuse admission only once this target has a pending launcher witness.
      const blocked = await f.release("1.0.0-cccccccccccc");
      const pending = join(f.root, "saw-pending");
      blocked.digest = replaceSealed(
        blocked.dir,
        "app/cli.js",
        `import { readdirSync, writeFileSync } from "node:fs";
if (process.argv[2] === "--version") console.log("agent-bus v1.0.0-cccccccccccc");
if (process.argv[2] === "verify-serve-binding") {
  if (readdirSync(${JSON.stringify(bindings)}).some(name => name.endsWith(".before-1.0.0-cccccccccccc"))) {
    writeFileSync(${JSON.stringify(pending)}, "pending");
    process.exit(1);
  }
  console.log("serve-binding-v1");
}`
      );
      const denied = await held(blocked);
      expect(await readFile(pending, "utf8")).toBe("pending");
      expect(await readFile(checks, "utf8")).toBe("check\ncheck\n");
      expect(denied.exitCode).toBe(1);
      expect(denied.stderr).toContain("could not verify this installation's serving binding");
      await expectRefusalCleanup();
      expect(await held(b)).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(b.dir, b.bun));
      const bound = await witnesses();
      expect(bound.length).toBe(before.length + 1);
      const boundInode = (await lstat(f.launcher)).ino;
      expect(await held(b)).toMatchObject({ exitCode: 0, stderr: "" });
      expect((await lstat(f.launcher)).ino).toBe(boundInode);
      expect(await witnesses()).toEqual(bound);
      expect(await held(a)).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await witnesses()).toHaveLength(bound.length + 1);
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(a.dir, a.bun));
      await expectUnchangedState();
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "a held station bind refuses absent, damaged or unadmitted entries even with a valid writer",
  async () => {
    const f = await fixture();
    try {
      const { b, held, expectRefusalCleanup } = await prepareHeldBinding(f);
      const station = fakeRelease(f.releases, "1.0.0-cccccccccccc", f.bunA, { station: true });
      const wrong = fakeRelease(f.releases, "1.0.0-dddddddddddd", f.bunA, { station: true });
      const file = "app/station.js";
      wrong.digest = replaceSealed(
        wrong.dir,
        file,
        `if (process.argv[2] === "verify-station-binding") { console.log("serve-binding-v1"); process.exit(0); }\n` +
          (await readFile(join(wrong.dir, file), "utf8"))
      );
      const damaged = fakeRelease(f.releases, "1.0.0-eeeeeeeeeeee", f.bunA, { station: true });
      mutate(join(damaged.dir, file), 0o444, () =>
        appendFileSync(join(damaged.dir, file), "// changed")
      );
      await writeFile(f.toolLog, "");
      for (const target of [b, damaged, wrong]) {
        expect((await held(target, "station")).exitCode).toBe(1);
        await expectRefusalCleanup();
      }
      // The same station must pass admission in the owned job's state directory.
      const refuse = join(f.bus, "refuse-station");
      await writeFile(refuse, "");
      const before = await snapshot(f.home);
      expect((await held(station, "station")).exitCode).toBe(1);
      expect(await snapshot(f.home)).toEqual(before);
      unlinkSync(refuse);
      expect(await held(station, "station")).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.toolLog, "utf8")).toBe("");
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "crossing roles requires an explicit held bind and preserves the owned serve job",
  async () => {
    const f = await fixture();
    try {
      const { a, b, held, expectRefusalCleanup, expectUnchangedState } =
        await prepareHeldBinding(f);
      const station = fakeRelease(f.releases, "1.0.0-cccccccccccc", f.bunB, { station: true });
      await writeFile(f.toolLog, "");
      await writeFile(join(f.root, "enable-late"), "");
      expect((await held(station, "station")).stderr).toContain("not positively disabled");
      await expectRefusalCleanup();
      unlinkSync(join(f.root, "enable-late"));
      expect(await held(station, "station")).toMatchObject({ exitCode: 0, stderr: "" });
      const ran = await command([f.launcher, "serve"], f.env, f.bus);
      expect(JSON.parse(ran.stdout)).toMatchObject({
        role: "station",
        args: ["serve"],
        runtime: "B",
        release: "1.0.0-cccccccccccc",
      });
      const bound = await snapshot(f.home);
      // Both entries report the same version. The role still has to be explicit.
      expect((await held(station)).exitCode).toBe(1);
      for (const args of [
        releaseArgs(a),
        releaseArgs(station, "writer"),
        ["--runtime-only", "--bun", f.bunA],
        ["--bun", f.bunA],
      ]) {
        expect((await f.install(args)).exitCode).toBe(1);
      }
      expect(await snapshot(f.home)).toEqual(bound);
      expect(await held(station, "writer")).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(station.dir, station.bun));
      expect(await readFile(f.toolLog, "utf8")).toBe("");
      expect(await f.install(releaseArgs(b, "writer"))).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(b.dir, b.bun));
      await expectUnchangedState();
      unlinkSync(f.launcher);
      for (const evidence of ["job", "station"]) {
        if (evidence === "station") {
          unlinkSync(f.plist);
          await mkdir(join(f.bus, "station"));
        }
        const before = await snapshot(f.root);
        expect((await f.install(releaseArgs(a))).stderr).toContain("missing managed launcher");
        expect(await snapshot(f.root)).toEqual(before);
      }
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

const manualTool = (name: string) => ({
  name,
  inputSchema: {
    type: "object",
    properties: { runtime: { type: "string", enum: ["other", "human", "claude"] } },
    required: ["runtime"],
  },
});
const manualTools = [manualTool("bus_join"), manualTool("bus_takeover")] as const;

function stationServer(version: string, catalogue: object = { tools: manualTools }) {
  const reply = { ledger: "bfixture", version, listVersion: version, catalogue };
  const calls: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/mcp")
        return new Response(null, { status: 404 });
      const { id, method, params } = (await request.json()) as {
        id: number;
        method: string;
        params: { name?: string };
      };
      const list = method === "tools/list";
      if (
        (!list && method !== "tools/call") ||
        request.headers.get("mcp-method") !== method ||
        request.headers.get("mcp-name") !== (list ? null : "bus_queries") ||
        (!list && params.name !== "bus_queries")
      )
        return new Response(null, { status: 400 });
      calls.push(method);
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: "agent-bus",
              version: list ? reply.listVersion : reply.version,
            },
          },
          ...(list ? reply.catalogue : { structuredContent: { ledger: reply.ledger } }),
        },
      });
    },
  });
  currentTest().onTestFinished(() => server.stop(true));
  return { reply, calls, port: String(server.port) };
}

test(
  "station readiness verifies both membership tools in ordinary and manual mode",
  async () => {
    const f = await fixture();
    const version = "1.0.0-cccccccccccc";
    const station = fakeRelease(f.releases, version, f.bunA, { station: true });
    const claim = (name: string, fields = {}) => ({
      name,
      inputSchema: {
        type: "object",
        properties: {
          runtime: { type: "string", enum: ["other", "codex"] },
          codexThreadId: { type: "string" },
        },
        required: ["runtime"],
        ...fields,
      },
    });
    const member = claim("bus_join");
    const takeover = claim("bus_takeover");
    const complete = { tools: [member, takeover] };
    const { reply, calls, port } = stationServer(version, complete);
    await mkdir(join(f.bus, "station"), { mode: 0o700 });
    await writeFile(
      join(f.bus, "station/target.json"),
      JSON.stringify({ incarnation: reply.ledger, codex: "ordinary" }),
      { mode: 0o600 }
    );
    await writeFile(f.launcher, releaseLauncher(station.dir, station.bun, "station"), {
      mode: 0o755,
    });
    f.env.AGENT_BUS_PORT = port;
    await writeJob(f.plist, {
      Label: f.label,
      ProgramArguments: [f.launcher, "serve"],
      EnvironmentVariables: { AGENT_BUS_DIR: f.bus, AGENT_BUS_PORT: port },
    });
    expect(await f.install(releaseArgs(station, "station"))).toMatchObject({
      exitCode: 0,
      stderr: "",
    });
    expect(calls).toEqual(["tools/call", "tools/list"]);

    // Exercise only the restart check for the negative cases. The same
    // successful ledger reply must never hide a narrowed local catalogue.
    const source = await readFile(installer, "utf8");
    const probe = source.match(/^wait_for_station\(\) \{\n[\s\S]*?^' .*?\n    fail .*\n\}$/gm);
    expect(probe).toHaveLength(1);
    const check = async (expected = ["tools/call", "tools/list"]) => {
      calls.length = 0;
      const response = await command(
        ["/bin/sh", "-ec", `fail() { exit 1; }\n${probe![0]}\nwait_for_station`],
        {
          ...f.env,
          bun_bin: station.bun,
          release: station.dir,
          bus_port: port,
          bus_dir: f.bus,
        },
        f.root
      );
      expect(calls).toEqual(expected);
      return response.exitCode;
    };
    expect(await check()).toBe(0);
    reply.listVersion = "old";
    expect(await check()).toBe(1);
    reply.listVersion = version;
    for (reply.catalogue of [
      { tools: [member] },
      { tools: [member, takeover, takeover] },
      { tools: [member, takeover, { name: "bus_query" }] },
      { ...complete, nextCursor: "more" },
      { tools: [{ name: "bus_join" }, takeover] },
      { tools: [member, claim("bus_takeover", { required: ["runtime", "codexThreadId"] })] },
      {
        tools: [
          claim("bus_join", {
            properties: {
              ...member.inputSchema.properties,
              runtime: { type: "string", enum: ["other"] },
            },
          }),
          takeover,
        ],
      },
      {
        tools: [
          member,
          claim("bus_takeover", {
            properties: { ...takeover.inputSchema.properties, codexThreadId: { type: "number" } },
          }),
        ],
      },
    ])
      expect(await check()).toBe(1);

    await writeFile(
      join(f.bus, "station/target.json"),
      JSON.stringify({ incarnation: reply.ledger })
    );
    const [joinTool, takeoverTool] = manualTools;
    reply.catalogue = { tools: manualTools };
    reply.ledger = "another";
    expect(await check(["tools/call"])).toBe(1);
    reply.ledger = "bfixture";
    reply.version = "old";
    expect(await check(["tools/call"])).toBe(1);
    reply.version = version;
    expect(await check()).toBe(0);
    for (reply.catalogue of [
      { tools: [joinTool] },
      { tools: [...manualTools, { name: "bus_query" }] },
      { tools: [member, takeoverTool] },
      { tools: [joinTool, takeover] },
      {
        tools: [
          claim("bus_join", { properties: { runtime: member.inputSchema.properties.runtime } }),
          takeoverTool,
        ],
      },
      {
        tools: [
          joinTool,
          claim("bus_takeover", {
            properties: {
              ...takeoverTool.inputSchema.properties,
              codexThreadId: { type: "string" },
            },
          }),
        ],
      },
    ])
      expect(await check()).toBe(1);
  },
  RELEASE_TEST_TIMEOUT_MS
);

async function freshStationFixture({ failAfterSpend = false } = {}) {
  const f = await fixture();
  await rm(f.bus, { recursive: true });
  await mkdir(f.bus, { mode: 0o700 });
  const id = "1.0.0-cccccccccccc";
  const station = fakeRelease(f.releases, id, f.bunA, { station: true });
  const { reply, calls, port } = stationServer(id);
  f.env.AGENT_BUS_PORT = port;
  const copy = await inspectionFixture(f);
  const probe = await tcpProbe(f);
  const domain = `gui/${process.getuid?.()}`;
  const loaded = join(f.root, "loaded");
  await executable(
    join(f.root, "inspect-job"),
    `if [ "$*" = "print-disabled ${domain}" ]; then
  [ ! -f truncated ] || exit 0
  echo 'disabled services = {'
  echo '  "${f.label}.other" => disabled'
  [ ! -f disabled ] || echo '  "${f.label}" => disabled'
  echo '}'
  exit 0
fi
[ "$*" = "print ${domain}/${f.label}" ] || exit 93
[ ! -f loaded ] || exit 0
printf 'Bad request.\\nCould not find service "%s" in domain for user gui: %s\\n' '${f.label}' "$(id -u)" >&2
exit 113`
  );
  // This stand-in records calls at the package boundary. It deliberately
  // knows nothing about launchd, role selection or socket ownership.
  const cli = await readFile(join(station.dir, "app/cli.js"), "utf8");
  const digest = replaceSealed(
    station.dir,
    "app/cli.js",
    `
import { appendFileSync, writeFileSync } from "node:fs";
const action = process.argv[2];
if (action === "prepare-station" || action === "claim-station") {
  appendFileSync(${JSON.stringify(f.toolLog)}, action + "\\n");
  if (action === "prepare-station") console.log("${IDENTITY}");
  else if (${failAfterSpend}) {
    writeFileSync(process.env.AGENT_BUS_DIR + "/.mailbox-bootstrap-spent-v1",
      JSON.stringify({version: 1, installation: "${IDENTITY}", kind: "station-spent"}), { mode: 0o600, flag: "wx" });
    process.exit(1);
  } else writeFileSync(process.env.AGENT_BUS_DIR + "/installation-id", "${IDENTITY}\\n", { mode: 0o600, flag: "wx" });
  process.exit(0);
}
${cli}`
  );
  const install = ["/bin/sh", copy, ...releaseArgs({ ...station, digest }, "station")];
  const prepare = [...install, "--prepare-station"];
  // Staging and cleaning up temporary files can change directory mtimes.
  const state = async () => [
    await snapshot(f.bus),
    (await snapshot(f.agents)).slice(1),
    (await snapshot(join(f.home, ".local/bin"))).slice(1),
    await readFile(f.toolLog, "utf8"),
  ];
  const refused = async (args: string[], step = 0, table = clear) => {
    const before = await state();
    const result = await probe(args, step, table);
    expect(result.exitCode, result.stderr).toBe(1);
    expect(await state()).toEqual(before);
  };
  const busy = clear + `tcp46 0 0 *.${port} *.* LISTEN\n`;
  const pair = async () => {
    expect(await probe(prepare)).toEqual({ exitCode: 0, stdout: `${IDENTITY}\n`, stderr: "" });
    expect(await readFile(f.toolLog, "utf8")).toBe("prepare-station\n");
    expect(existsSync(f.launcher)).toBe(false);
    expect(existsSync(f.plist)).toBe(false);
    expect(existsSync(join(f.bus, "installation-id"))).toBe(false);

    await mkdir(join(f.bus, "station"), { mode: 0o700 });
    await writeFile(
      join(f.bus, "station/target.json"),
      JSON.stringify({ incarnation: reply.ledger }),
      { mode: 0o600 }
    );
  };
  const unverified = ["/bin/sh", copy, ...releaseArgs(station, "station"), "--prepare-station"];
  return {
    f,
    station,
    reply,
    calls,
    domain,
    loaded,
    busy,
    refused,
    unverified,
    prepare,
    pair,
    install,
    probe,
  };
}

test(
  "a fresh manual station refuses a conflicting job, uncertain port or foreign files before claim",
  async () => {
    const { f, calls, loaded, busy, refused, unverified, prepare, pair, install } =
      await freshStationFixture();
    // The original manifest digest predates the change to app/cli.js.
    await refused(unverified);
    await writeFile(loaded, "");
    await refused(prepare);
    await rm(loaded);
    await refused(prepare, 1, busy);
    await pair();
    await writeFile(f.launcher, "foreign");
    await refused(install);
    await rm(f.launcher);
    await writeFile(f.plist, "foreign");
    await refused(install);
    await rm(f.plist);
    await writeFile(loaded, "");
    await refused(install);
    await rm(loaded);
    const disabled = join(f.root, "disabled");
    await writeFile(disabled, "");
    await refused(install);
    await rm(disabled);
    const truncated = join(f.root, "truncated");
    await writeFile(truncated, "");
    await refused(install);
    await rm(truncated);
    await refused(install, 1, header);
    await refused(install, 2, busy);
    expect(calls).toEqual([]);
  },
  RELEASE_TEST_TIMEOUT_MS
);

for (const stage of ["spend", "identity publication"]) {
  test(
    `a first station interruption after ${stage} preserves both generated files`,
    async () => {
      const failAfterSpend = stage === "spend";
      const { f, station, calls, busy, refused, prepare, pair, install, probe } =
        await freshStationFixture({ failAfterSpend });
      await pair();
      const stopped = failAfterSpend ? await probe(install) : await probe(install, 3, busy);
      expect(stopped.exitCode).toBe(1);
      expect(stopped.stderr).toContain("station setup was interrupted");
      expect(await readFile(f.toolLog, "utf8")).toBe("prepare-station\nclaim-station\n");
      expect(calls).toEqual([]);
      const identity = join(f.bus, "installation-id");
      if (failAfterSpend) {
        expect(existsSync(identity)).toBe(false);
        expect(existsSync(join(f.bus, ".mailbox-bootstrap-spent-v1"))).toBe(true);
      } else {
        expect(await readFile(identity, "utf8")).toBe(`${IDENTITY}\n`);
        await refused(prepare);
      }

      // Without a published identity, leave the staged pair for operator recovery.
      for (const target of [f.launcher, f.plist]) {
        const dir = dirname(target);
        const saved = (await readdir(dir))
          .map((name) => join(dir, name))
          .filter((path) => path.startsWith(`${target}.tmp.`));
        expect(saved).toHaveLength(1);
        expect(stopped.stderr).toContain(saved[0]!);
        expect(existsSync(target)).toBe(false);
        if (target === f.launcher)
          expect(await readFile(saved[0]!, "utf8")).toBe(
            releaseLauncher(station.dir, station.bun, "station")
          );
        else {
          const result = await command(
            ["/usr/bin/plutil", "-convert", "json", "-o", "-", saved[0]!],
            f.env,
            f.root
          );
          expect(JSON.parse(result.stdout)).toMatchObject({
            Label: f.label,
            ProgramArguments: [f.launcher, "serve"],
            EnvironmentVariables: { AGENT_BUS_DIR: f.bus, AGENT_BUS_PORT: f.env.AGENT_BUS_PORT },
          });
        }
        if (!failAfterSpend) {
          await link(saved[0]!, target);
          await rm(saved[0]!);
        }
      }
    },
    RELEASE_TEST_TIMEOUT_MS
  );
}

test(
  "a fresh manual station starts without bootout and recovers an interrupted update on the same role",
  async () => {
    const { f, station, reply, calls, domain, refused, prepare, pair, install, probe } =
      await freshStationFixture();
    await pair();
    expect(await probe(install)).toMatchObject({ exitCode: 0, stderr: "" });
    expect(await readFile(f.toolLog, "utf8")).toBe(
      `prepare-station\nclaim-station\nlaunchctl bootstrap ${domain} ${f.plist}\n`
    );
    expect(await readFile(join(f.bus, "installation-id"), "utf8")).toBe(`${IDENTITY}\n`);
    expect(await readFile(f.launcher, "utf8")).toBe(
      releaseLauncher(station.dir, station.bun, "station")
    );
    expect(calls).toEqual(["tools/call", "tools/list"]);
    const saved = await snapshot(f.bus);
    const job = await readFile(f.plist);
    const nextId = "1.0.0-dddddddddddd";
    const next = fakeRelease(f.releases, nextId, f.bunB, { station: true });
    const args = releaseArgs(next, "station");
    calls.length = 0;
    expect((await f.install(args, { FAIL_BOOTSTRAP: "1" })).exitCode).toBe(1);
    expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(next.dir, next.bun, "station"));
    expect(calls).toHaveLength(0);
    reply.version = nextId;
    reply.listVersion = nextId;
    expect(await f.install(args)).toMatchObject({ exitCode: 0, stderr: "" });
    expect(calls).toEqual(["tools/call", "tools/list"]);
    expect(await readFile(f.toolLog, "utf8")).not.toContain("/health");
    expect(await snapshot(f.bus)).toEqual(saved);
    expect(await readFile(f.plist)).toEqual(job);

    // Losing the job, then both files, cannot authorize first use.
    await rm(f.plist);
    await refused(install);
    await rm(f.launcher);
    await refused(install);
    await refused(prepare);
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "release mode binds the launcher to a verified release without a checkout, and source rollback adopts it",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const sourceLauncher = await readFile(f.launcher, "utf8");
      const plist = await readFile(f.plist, "utf8");
      const a = await f.release("1.0.0-aaaaaaaaaaaa");
      const b = await f.release("1.0.0-bbbbbbbbbbbb");
      // A bunfig.toml where the installer, launcher and hook run: its preload must never load.
      const preloaded = join(f.root, "bunfig-preloaded");
      await writeFile(
        join(f.root, "preload.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(preloaded)}, "1");\n`
      );
      for (const dir of [f.root, f.bus])
        await writeFile(
          join(dir, "bunfig.toml"),
          `preload = [${JSON.stringify(join(f.root, "preload.js"))}]\n`
        );
      const stateBefore = await snapshot(f.bus);
      // No source root anywhere: the release's own installer, with no AGENT_BUS_REPO.
      const { AGENT_BUS_REPO: _, ...withoutSource } = f.env;
      for (const target of [a, b]) {
        await writeFile(f.toolLog, "");
        const result = await command(
          ["/bin/sh", join(target.dir, "app/install-launch-agents.sh"), ...releaseArgs(target)],
          withoutSource,
          f.root
        );
        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(target.dir, target.bun));
        expect((await lstat(f.launcher)).mode & 0o777).toBe(0o755);
        expect(await readFile(f.plist, "utf8")).toBe(plist);
        expect(await readFile(f.toolLog, "utf8")).not.toMatch(/fluree|tunnel|scp|ssh/);
        // The launcher and the real plugin hook run this release's code under env -i, without dotenv.
        for (const [args, expectedArgs] of [
          [[f.launcher, "serve"], ["serve"]],
          [["/bin/sh", "-c", hookCommand], ["claude-wake"]],
        ]) {
          const ran = await command(args!, { HOME: f.home, PATH: "/usr/bin:/bin" }, f.bus, "{}\n");
          expect(ran).toMatchObject({ exitCode: 0, stderr: "" });
          expect(JSON.parse(ran.stdout)).toEqual({
            runtime: "A",
            runtimePath: f.bunA,
            args: expectedArgs,
            dotenv: null,
            release: target.dir.split("/").at(-1),
          });
        }
      }
      expect(await snapshot(f.bus)).toEqual(stateBefore);
      expect(existsSync(preloaded)).toBe(false);
      // Each activation kept the binding it replaced: first the source launcher, then A's.
      const bindings = join(f.home, ".local/share/agent-bus/bindings");
      const records = (await readdir(bindings)).sort();
      expect(records).toHaveLength(2);
      expect(records[0]).toMatch(/^launcher\.\d{8}T\d{6}Z\.\d+\.before-1\.0\.0-aaaaaaaaaaaa$/);
      expect(await readFile(join(bindings, records[0]!), "utf8")).toBe(sourceLauncher);
      expect(records[1]).toMatch(/\.before-1\.0\.0-bbbbbbbbbbbb$/);
      expect(await readFile(join(bindings, records[1]!), "utf8")).toBe(
        releaseLauncher(a.dir, a.bun)
      );
      // Rolling back to source uses the runtime-only path, which owns a release launcher.
      expect(await f.install(["--runtime-only", "--bun", f.bunB])).toMatchObject({
        exitCode: 0,
        stderr: "",
      });
      const source = await command([f.launcher, "--help"], { HOME: f.home, PATH: "/bin" }, f.bus);
      expect(JSON.parse(source.stdout)).toEqual({ runtime: "B", args: ["--help"], dotenv: null });
      expect(await readFile(f.plist, "utf8")).toBe(plist);
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "a v2 launcher upgrades through PATH and pins the resolved global Bun",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0 });
      const previous = join(f.releases, "1.0.0-aaaaaaaaaaaa");
      const legacy =
        "#!/bin/sh\n# agent-bus managed release launcher v2\nexec " +
        `${quote(join(previous, "runtime/bun"))} --no-env-file ` +
        `--config=${quote(join(previous, "app/bunfig.toml"))} ${quote(join(previous, "app/cli.js"))} "$@"\n`;
      await writeFile(f.launcher, legacy);
      const target = await f.release("1.0.0-bbbbbbbbbbbb");
      const args = ["--release", target.dir, "--expect", target.digest];
      const pathBun = join(f.tools, "bun");
      await rm(pathBun);
      await symlink(f.bunA, pathBun);
      expect(await f.install(args)).toMatchObject({ exitCode: 0, stderr: "" });
      const bindings = join(f.home, ".local/share/agent-bus/bindings");
      const records = await readdir(bindings);
      expect(records).toHaveLength(1);
      expect(await readFile(join(bindings, records[0]!), "utf8")).toBe(legacy);
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(target.dir, f.bunA));
      await rm(pathBun);
      await symlink(f.bunB, pathBun);
      const ran = await command([f.launcher, "--help"], f.env, f.root);
      expect(ran.exitCode).toBe(0);
      expect(JSON.parse(ran.stdout)).toMatchObject({ runtimePath: f.bunA, runtime: "A" });
      const before = await snapshot(f.root);
      const refused = await f.install(args);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain("Bun differs");
      expect(await snapshot(f.root)).toEqual(before);
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "release mode refuses bad arguments, unverified or misplaced releases before any write",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const good = await f.release("1.0.0-cccccccccccc");
      // A substitute could forward to the exact version while executing arbitrary code first.
      const substitute = join(f.root, "substitute-bun");
      await executable(substitute, `echo ran >> ${quote(f.toolLog)}\nexec ${quote(f.bunA)} "$@"`);
      const fifo = join(f.root, "fifo-bun");
      expect(Bun.spawnSync(["/usr/bin/mkfifo", fifo]).exitCode).toBe(0);
      chmodSync(fifo, 0o755);
      const changedCli = await f.release("1.0.0-abababababab");
      mutate(join(changedCli.dir, "app"), 0o555, () =>
        mutate(join(changedCli.dir, "app/cli.js"), 0o444, () =>
          appendFileSync(join(changedCli.dir, "app/cli.js"), "// changed\n")
        )
      );
      // A verifier that always passes, sealed under its own digest: only the installer's
      // anchor, computed before any release code runs, stands between it and activation.
      const lenient = await f.release("1.0.0-acacacacacac");
      replaceSealed(lenient.dir, "app/release.js", "process.exit(0);\n");
      const outside = fakeRelease(f.root, "1.0.0-eeeeeeeeeeee", f.bunA);
      const cases: Array<[string[], string]> = [
        [releaseArgs({ ...good, digest: "0".repeat(64) }), "did not verify"],
        [releaseArgs({ ...good, bun: substitute }), "Bun differs"],
        [releaseArgs({ ...good, bun: fifo }), "not an executable file"],
        [releaseArgs(changedCli), "did not verify"],
        [releaseArgs(lenient), "did not verify"],
        [releaseArgs(outside), "not directly inside"],
        [releaseArgs({ ...good, dir: join(f.releases, "missing") }), "does not exist"],
        [["--release", "relative", "--expect", good.digest], "absolute directory"],
        [["--release", good.dir], "requires --expect"],
        [[...releaseArgs(good), "--bun", f.bunA], "more than once"],
        [[...releaseArgs(good), "--role", "remote"], "--role"],
        [[...releaseArgs(good, "writer"), "--role", "station"], "more than once"],
        [[...releaseArgs(good), "--prepare-station"], "requires --role station"],
        [
          [...releaseArgs(good, "station"), "--prepare-station", "--bind-only"],
          "cannot be combined",
        ],
        [["--runtime-only", "--bun", f.bunA, "--role", "writer"], "--role requires --release"],
        [
          ["--expect", good.digest, "--runtime-only", "--bun", f.bunA],
          "--expect requires --release",
        ],
        [[...releaseArgs(good), "--runtime-only"], "cannot be combined with --runtime-only"],
        [[...releaseArgs(good), "--remote", "host"], "cannot be combined with --remote"],
        [[...releaseArgs(good), "--release", good.dir], "more than once"],
      ];
      for (const [args, reason] of cases) {
        await writeFile(f.toolLog, "");
        const before = await snapshot(f.root);
        const result = await f.install(args);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(reason);
        expect(await snapshot(f.root)).toEqual(before);
        expect(await readFile(f.toolLog, "utf8")).toBe("");
      }
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

for (const kind of [
  "marker-only",
  "appended",
  "outside-releases",
  "relative",
  "dot-release",
  "v2-external-bun",
  "relative-bun",
]) {
  test(
    `refuses a ${kind} release launcher before any write or service operation`,
    async () => {
      const f = await fixture();
      try {
        const good = await f.release("1.0.0-ffffffffffff");
        const genuine = releaseLauncher(good.dir, good.bun);
        const content = {
          "marker-only": "#!/bin/sh\n# agent-bus managed release launcher v2\necho foreign\n",
          appended: `${genuine}echo foreign\n`,
          "v2-external-bun": genuine.replace("launcher v3", "launcher v2"),
          "relative-bun": releaseLauncher(good.dir, "bun"),
          "outside-releases": releaseLauncher(join(f.root, "elsewhere/1.0.0-ffffffffffff"), f.bunA),
          relative: releaseLauncher("releases/1.0.0-ffffffffffff", f.bunA),
          "dot-release": releaseLauncher(join(f.releases, ".tmp-1.0.0-ffffffffffff"), f.bunA),
        }[kind]!;
        await writeFile(f.launcher, content, { mode: 0o755 });
        const before = await snapshot(f.root);
        const result = await f.install(releaseArgs(good));
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("Refusing foreign launcher");
        expect(await snapshot(f.root)).toEqual(before);
      } finally {
        await f.dispose();
      }
    },
    RELEASE_TEST_TIMEOUT_MS
  );
}

test(
  "release mode hashes each file it runs with system tools before running any of them",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const ran = join(f.root, "release-code-ran");
      const marking = `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "1");\n`;
      const preload = join(f.root, "marking-preload.js");
      await writeFile(preload, marking);
      const preloading = `preload = [${JSON.stringify(preload)}]\n`;
      const changeInPlace = (dir: string, path: string, content: string) => {
        const file = join(dir, path);
        mutate(join(file, ".."), 0o555, () =>
          mutate(file, 0o444, () => writeFileSync(file, content))
        );
      };
      // Each is changed after sealing and offered under its recorded digest.
      const verifier = await f.release("1.0.0-a1a1a1a1a1a1");
      changeInPlace(verifier.dir, "app/release.js", `${marking}process.exit(0);\n`);
      const config = await f.release("1.0.0-a2a2a2a2a2a2");
      changeInPlace(config.dir, "app/bunfig.toml", preloading);
      // The same bytes, but through a link to a file outside the release.
      const linked = await f.release("1.0.0-a3a3a3a3a3a3");
      const outsideCopy = join(f.root, "release-copy.js");
      cpSync(join(linked.dir, "app/release.js"), outsideCopy);
      mutate(join(linked.dir, "app"), 0o555, () => {
        unlinkSync(join(linked.dir, "app/release.js"));
        symlinkSync(outsideCopy, join(linked.dir, "app/release.js"));
      });
      // The whole app directory replaced by a link to an identical copy outside.
      const linkedApp = await f.release("1.0.0-a4a4a4a4a4a4");
      const appCopy = join(f.root, "app-copy");
      cpSync(join(linkedApp.dir, "app"), appCopy, { recursive: true });
      chmodSync(linkedApp.dir, 0o755);
      chmodSync(join(linkedApp.dir, "app"), 0o755);
      renameSync(join(linkedApp.dir, "app"), join(f.root, "app-moved"));
      symlinkSync(appCopy, join(linkedApp.dir, "app"));
      chmodSync(linkedApp.dir, 0o555);
      // A FIFO in the config's place: a hash would wait on it forever, so its type is checked first.
      const fifo = await f.release("1.0.0-a8a8a8a8a8a8");
      mutate(join(fifo.dir, "app"), 0o555, () => {
        unlinkSync(join(fifo.dir, "app/bunfig.toml"));
        expect(Bun.spawnSync(["/usr/bin/mkfifo", join(fifo.dir, "app/bunfig.toml")]).exitCode).toBe(
          0
        );
      });
      // A manifest, sealed under its own digest, that no longer lists the Bun config.
      const unlisted = await f.release("1.0.0-a5a5a5a5a5a5");
      const unlistedDigest = reseal(unlisted.dir, (manifest) => {
        manifest.files = manifest.files.filter((file) => file.path !== "app/bunfig.toml");
      });
      const cases: Array<[string, string, string]> = [
        [verifier.dir, verifier.digest, "app/release.js differs from its manifest"],
        [config.dir, config.digest, "app/bunfig.toml differs from its manifest"],
        [linked.dir, linked.digest, "app/release.js is not a regular file"],
        [linkedApp.dir, linkedApp.digest, "app is missing or a link"],
        [unlisted.dir, unlistedDigest, "its manifest does not list app/bunfig.toml"],
        [fifo.dir, fifo.digest, "app/bunfig.toml is not a regular file"],
      ];
      for (const [dir, digest, reason] of cases) {
        await writeFile(f.toolLog, "");
        const before = await snapshot(f.root);
        const result = await f.install(releaseArgs({ dir, digest, bun: f.bunA }));
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(reason);
        expect(existsSync(ran)).toBe(false);
        expect(await snapshot(f.root)).toEqual(before);
        expect(await readFile(f.toolLog, "utf8")).toBe("");
      }
      // Positive controls: resealed and offered under the new digest, each change does run.
      for (const [id, path, content] of [
        ["1.0.0-a6a6a6a6a6a6", "app/release.js", `${marking}process.exit(0);\n`],
        ["1.0.0-a7a7a7a7a7a7", "app/bunfig.toml", preloading],
      ] as const) {
        const control = await f.release(id);
        const digest = replaceSealed(control.dir, path, content);
        await f.install(releaseArgs({ ...control, digest }));
        expect(existsSync(ran)).toBe(true);
        unlinkSync(ran);
      }
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "release mode binds one spelling of the release and refuses the root, . and ..",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const good = await f.release("1.0.0-b1b1b1b1b1b1");
      // A link in the releases directory named like a release: a trailing slash must not
      // make the directory test follow it.
      const alias = join(f.releases, "1.0.0-b2b2b2b2b2b2");
      await symlink(good.dir, alias);
      const cases: Array<[string, string]> = [
        ["/", "absolute directory"],
        ["//", "absolute directory"],
        [`${good.dir}/.`, "not . or .."],
        [`${good.dir}/..`, "not . or .."],
        [`${f.releases}/../releases/${good.dir.split("/").at(-1)}`, "not . or .."],
        [`${alias}/`, "not a real directory"],
        [`${alias}//`, "not a real directory"],
      ];
      for (const [path, reason] of cases) {
        await writeFile(f.toolLog, "");
        const before = await snapshot(f.root);
        const result = await f.install(releaseArgs({ ...good, dir: path }));
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(reason);
        expect(await snapshot(f.root)).toEqual(before);
        expect(await readFile(f.toolLog, "utf8")).toBe("");
      }
      const bound = await f.install(releaseArgs({ ...good, dir: `${good.dir}//` }));
      expect(bound).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(good.dir, good.bun));
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

/** Writes a serve job as XML, from its JSON shape, the way launchd reads it. */
async function writeJob(path: string, job: Record<string, unknown>) {
  await writeFile(path, JSON.stringify(job));
  const converted = await command(
    ["/usr/bin/plutil", "-convert", "xml1", path],
    { PATH: "/usr/bin:/bin" },
    "/"
  );
  expect(converted.exitCode).toBe(0);
}

test(
  "binding preflight refuses old and inconclusive exact target commands before any mutation",
  async () => {
    for (const [probe, diagnostic] of [
      ['console.log("old cli help");', "did not prove"],
      ['console.log("serve-binding-v1"); process.exitCode = 2;', "could not verify"],
      ['console.log("first-create-reservation-v1");', "cannot authorize"],
      ['console.log("warning\\nserve-binding-v1");', "did not prove"],
    ] as const) {
      const f = await fixture();
      try {
        expect(await f.install()).toMatchObject({ exitCode: 0 });
        const old = await f.release("1.0.0-aaaabbbbcccc");
        const digest = replaceSealed(
          old.dir,
          "app/cli.js",
          `
const flag = process.argv[2];
if (flag === "--version") console.log("agent-bus v1.0.0-aaaabbbbcccc");
else if (flag === "verify-serve-binding") { ${probe} }
`
        );
        await writeFile(f.entry, `if (process.argv[2] === "verify-serve-binding") { ${probe} }\n`);
        await writeFile(f.toolLog, "");
        const before = await snapshot(f.root);
        for (const args of [["--runtime-only", "--bun", f.bunA], releaseArgs({ ...old, digest })]) {
          const refused = await f.install(args);
          expect(refused.exitCode).not.toBe(0);
          expect(refused.stderr).toContain(diagnostic);
          expect(await snapshot(f.root)).toEqual(before);
          expect(await readFile(f.toolLog, "utf8")).toBe("");
        }
      } finally {
        await f.dispose();
      }
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test.skipIf(process.platform !== "darwin")(
  "activation keeps the owned serve job byte for byte and waits on its own port",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const good = await f.release("1.0.0-c1c1c1c1c1c1");
      // The owned job as another installer wrote it: no HOME, its own port and state.
      const otherBus = join(f.home, "other state");
      await mkdir(otherBus);
      const unset = { AGENT_BUS_PORT: "", AGENT_BUS_DIR: "" };
      // The kept job's own state directory is the one whose identity a release needs: a valid
      // one in the installer's directory or in HOME's default does not stand in for it.
      const homeDefault = join(f.home, ".agent-bus");
      await mkdir(homeDefault);
      await writeFile(join(homeDefault, "installation-id"), `${IDENTITY}\n`, { mode: 0o600 });
      await writeJob(f.plist, {
        Label: f.label,
        ProgramArguments: [f.launcher, "serve"],
        EnvironmentVariables: { AGENT_BUS_DIR: otherBus, AGENT_BUS_PORT: "47892" },
        KeepAlive: true,
        RunAtLoad: true,
      });
      await writeFile(f.toolLog, "");
      const unidentified = await snapshot(f.root);
      const refused = await f.install(releaseArgs(good), unset);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain(`No valid installation-id in ${otherBus}`);
      expect(await snapshot(f.root)).toEqual(unidentified);
      expect(await readFile(f.toolLog, "utf8")).toBe("");
      await writeFile(join(otherBus, "installation-id"), `${IDENTITY}\n`, { mode: 0o600 });
      for (const [env, port, overrides] of [
        [{ AGENT_BUS_DIR: otherBus, AGENT_BUS_PORT: "47892" }, "47892", unset],
        [
          { AGENT_BUS_DIR: otherBus, AGENT_BUS_PORT: "47892" },
          "47892",
          { AGENT_BUS_PORT: "47892", AGENT_BUS_DIR: otherBus },
        ],
        // No port of its own: serve's default applies, and that is the one waited on.
        [{ AGENT_BUS_DIR: otherBus }, "8096", unset],
      ] as const) {
        await writeJob(f.plist, {
          Label: f.label,
          ProgramArguments: [f.launcher, "serve"],
          EnvironmentVariables: env,
          KeepAlive: true,
          RunAtLoad: true,
        });
        for (const args of [releaseArgs(good), ["--runtime-only", "--bun", f.bunA]]) {
          const kept = await snapshot(f.plist);
          await writeFile(f.toolLog, "");
          expect(await f.install(args, overrides)).toMatchObject({ exitCode: 0, stderr: "" });
          expect(await snapshot(f.plist)).toEqual(kept);
          const calls = await readFile(f.toolLog, "utf8");
          expect(calls).toContain(`launchctl bootstrap gui/${process.getuid?.()} ${f.plist}\n`);
          expect(calls).toContain(`curl -fsS http://127.0.0.1:${port}/health\n`);
        }
      }
      expect(existsSync(join(otherBus, "agent-bus.log"))).toBe(false);
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test.skipIf(process.platform !== "darwin")(
  "activation refuses, unchanged, a serve job it does not own or an override it would not apply",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const good = await f.release("1.0.0-c2c2c2c2c2c2");
      const owned = {
        Label: f.label,
        ProgramArguments: [f.launcher, "serve"],
        EnvironmentVariables: { AGENT_BUS_DIR: f.bus, AGENT_BUS_PORT: "47892" },
      };
      const cases: Array<[string, () => Promise<void>, Record<string, string>, string]> = [
        [
          "another port",
          () => writeJob(f.plist, owned),
          {},
          "AGENT_BUS_PORT=47891 differs from its port 47892",
        ],
        [
          "another state directory",
          () => writeJob(f.plist, owned),
          { AGENT_BUS_PORT: "", AGENT_BUS_DIR: join(f.home, "elsewhere") },
          "AGENT_BUS_DIR differs from its state directory",
        ],
        [
          "a Program override",
          () => writeJob(f.plist, { ...owned, Program: "/bin/sh" }),
          { AGENT_BUS_PORT: "" },
          "not the owned job",
        ],
        [
          "another label",
          () => writeJob(f.plist, { ...owned, Label: "other" }),
          { AGENT_BUS_PORT: "" },
          "not the owned job",
        ],
        [
          "extra arguments",
          () => writeJob(f.plist, { ...owned, ProgramArguments: [f.launcher, "serve", "--x"] }),
          { AGENT_BUS_PORT: "" },
          "not the owned job",
        ],
        [
          "another launcher",
          () => writeJob(f.plist, { ...owned, ProgramArguments: [join(f.root, "other"), "serve"] }),
          { AGENT_BUS_PORT: "" },
          "not the owned job",
        ],
        [
          "a link to an owned job",
          async () => {
            const target = join(f.root, "linked.plist");
            await writeJob(target, owned);
            await symlink(target, f.plist);
          },
          { AGENT_BUS_PORT: "" },
          "not a regular file",
        ],
        [
          "unreadable contents",
          () => writeFile(f.plist, "not a plist\n"),
          { AGENT_BUS_PORT: "" },
          "not a readable plist",
        ],
      ];
      for (const [, prepare, overrides, reason] of cases) {
        await rm(f.plist, { force: true });
        await prepare();
        for (const args of [releaseArgs(good), ["--runtime-only", "--bun", f.bunA]]) {
          await writeFile(f.toolLog, "");
          const before = await snapshot(f.root);
          const result = await f.install(args, overrides);
          expect(result.exitCode).not.toBe(0);
          expect(result.stderr).toContain(reason);
          expect(await snapshot(f.root)).toEqual(before);
          expect(await readFile(f.toolLog, "utf8")).toBe("");
        }
      }
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "an interrupted release activation leaves the job unchanged and the same command recovers",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const plist = await snapshot(f.plist);
      const good = await f.release("1.0.0-c3c3c3c3c3c3");
      const args = releaseArgs(good);
      const failed = await f.install(args, { FAIL_BOOTSTRAP: "1" });
      expect(failed.exitCode).not.toBe(0);
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(good.dir, good.bun));
      expect(await snapshot(f.plist)).toEqual(plist);
      expect((await readdir(f.agents)).filter((name) => name.includes(".tmp."))).toEqual([]);
      expect(await f.install(args)).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await readFile(f.launcher, "utf8")).toBe(releaseLauncher(good.dir, good.bun));
      expect(await snapshot(f.plist)).toEqual(plist);
    } finally {
      await f.dispose();
    }
  },
  RELEASE_TEST_TIMEOUT_MS
);

test(
  "release activation needs this installation's identity and creates none",
  async () => {
    const f = await fixture();
    try {
      expect(await f.install()).toMatchObject({ exitCode: 0, stderr: "" });
      const good = await f.release("1.0.0-cccccccccccc");
      const identity = join(f.bus, "installation-id");
      const activate = () => f.install(releaseArgs(good));
      const refusals: Array<[string, () => Promise<void>]> = [
        ["missing", () => rm(identity, { force: true })],
        ["not a UUID", () => writeFile(identity, "hostname.local\n", { mode: 0o600 })],
        ["with a second line", () => writeFile(identity, `${IDENTITY}\n${IDENTITY}\n`)],
        [
          "a link to a valid one",
          async () => {
            await writeFile(join(f.root, "elsewhere-id"), `${IDENTITY}\n`);
            await symlink(join(f.root, "elsewhere-id"), identity);
          },
        ],
        ["a directory", () => mkdir(identity)],
        ["uppercase", () => writeFile(identity, `${IDENTITY.toUpperCase()}\n`)],
        ["not version 4", () => writeFile(identity, `${IDENTITY.replace("-4c7b-", "-3c7b-")}\n`)],
        ["split across lines", () => writeFile(identity, IDENTITY.replace("-1a2b", "-\n1a2b"))],
        ["with a NUL after it", () => writeFile(identity, `${IDENTITY}\0junk\n`)],
        // Stricter than serve, whose trim passes a byte-order mark: restore the file as written.
        ["with a byte-order mark", () => writeFile(identity, `\uFEFF${IDENTITY}\n`)],
      ];
      for (const [kind, arrange] of refusals) {
        await rm(identity, { recursive: true, force: true });
        await arrange();
        await writeFile(f.toolLog, "");
        const before = await snapshot(f.root);
        const result = await activate();
        expect({ kind, exitCode: result.exitCode }).toEqual({ kind, exitCode: 1 });
        expect(result.stderr).toContain("No valid installation-id");
        expect(await snapshot(f.root)).toEqual(before);
        expect(await readFile(f.toolLog, "utf8")).toBe("");
      }
      // The control: an established identity binds, as written or with the whitespace serve
      // trims, and activation leaves the file exactly as it was.
      for (const written of [
        `${IDENTITY}\n`,
        IDENTITY,
        `${IDENTITY}\r\n`,
        `  ${IDENTITY} \n\n`,
        `\n${IDENTITY}\n`,
      ]) {
        await rm(identity, { recursive: true, force: true });
        await writeFile(identity, written, { mode: 0o600 });
        const entry = async () => {
          const { ino, mtimeNs, mode } = await lstat(identity, { bigint: true });
          return { ino, mtimeNs, mode, bytes: await readFile(identity, "utf8") };
        };
        const before = await entry();
        const result = await activate();
        expect({ written, exitCode: result.exitCode, stderr: result.stderr }).toEqual({
          written,
          exitCode: 0,
          stderr: "",
        });
        // Not rewritten or replaced, even with the same bytes.
        expect(await entry()).toEqual(before);
        expect(before.bytes).toBe(written);
      }
    } finally {
      await f.dispose();
    }
    // Fifteen activations, each a full install-runtime run.
  },
  RELEASE_TEST_TIMEOUT_MS
);
