import { expect } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { BUILD } from "@agent-bus/protocol/version";
import { Effect } from "effect";
import type { StationTarget } from "../apps/agent-bus/src/station-transport.ts";
import { externalImports } from "../scripts/release.ts";
import { firstLine } from "./processes.ts";
import { sourceIsolated } from "./source-isolation.ts";
import { spawnSupervised } from "./supervised.ts";

const repo = resolve(import.meta.dir, "..");

async function buildStation(entry: string) {
  const result = await Bun.build({
    entrypoints: [join(repo, "apps/agent-bus/src/station-bin.ts")],
    target: "bun",
    env: "disable",
    minify: { syntax: true, whitespace: true },
    define: { AGENT_BUS_RELEASE: JSON.stringify(BUILD) },
    metafile: true,
  });
  if (!result.success || !result.metafile) throw new Error("Station bundle failed.");
  // Check emitted bytes across every output, including lazy imports. Resolve
  // workspace links before classifying inputs as dependencies.
  const emitted = new Set<string>();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const [file, input] of Object.entries(output.inputs)) {
      if (input.bytesInOutput > 0) emitted.add(relative(repo, realpathSync(resolve(repo, file))));
    }
  }
  expect(emitted.has("apps/agent-bus/src/participant-station.ts")).toBe(true);
  const forbidden = [...emitted].filter((file) => {
    if (file === "resources/installation/private-record.ts") return false;
    return (
      /^services\/(bus|installation)\//.test(file) ||
      /^resources\/(store|coordination|native|installation)\//.test(file) ||
      /^apps\/agent-bus\/(server|cli|src\/(serve|installation|local-host|station))\.ts$/.test(file)
    );
  });
  expect(forbidden).toEqual([]);
  expect(result.outputs).toHaveLength(1);
  const bundle = result.outputs[0]!;
  expect(externalImports(await bundle.text())).toEqual([]);
  await Bun.write(entry, bundle);
}

export const bundledStation = Effect.fnUntraced(function* (
  authority: string,
  target: StationTarget
) {
  const home = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync("/tmp/bus-client-")),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
  );
  const entry = join(home, "station.js");
  yield* Effect.promise(() => buildStation(entry));
  const dir = join(home, "bus");
  const root = join(dir, "station");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const name of ["authority.pem", target.station + ".key"])
    copyFileSync(join(authority, name), join(root, name));
  symlinkSync(join(authority, "bus.sock"), join(root, "bus.sock"));
  const identity = join(dir, "installation-id");
  writeFileSync(identity, `${target.station}\n`, { mode: 0o600 });
  const bind = (ledger: string) => {
    const { station, authority, incarnation, era, anchor } = target;
    writeFileSync(
      join(root, "target.json"),
      JSON.stringify({ station, authority, ledger, incarnation, era, anchor }),
      { mode: 0o600 }
    );
  };
  const run = (command: string) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        spawnSupervised(
          sourceIsolated(
            [process.execPath, "--no-env-file", "--no-install", entry, command],
            repo,
            [join(authority, "authority.key")]
          ),
          {
            cwd: home,
            env: { HOME: home, PATH: "/usr/bin:/bin", AGENT_BUS_DIR: dir, AGENT_BUS_PORT: "0" },
            stderr: "pipe",
          }
        )
      ),
      (child) =>
        Effect.promise(async () => {
          if (child.exitCode === null) child.kill();
          await child.exited;
        })
    );
  const finished = (command: string) =>
    Effect.gen(function* () {
      const child = yield* run(command);
      const code = yield* Effect.promise(() => child.exited).pipe(Effect.timeout("5 seconds"));
      const stdout = yield* Effect.promise(() => new Response(child.stdout).text());
      const stderr = yield* Effect.promise(() => new Response(child.stderr).text());
      return { code, stdout, stderr };
    }).pipe(Effect.scoped);

  // Same authority and keys. A mismatched history must fail before readiness.
  bind(target.ledger + "-other");
  expect(yield* finished("serve")).toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining("Cannot start the station"),
  });
  expect(readdirSync(dir).sort()).toEqual(["installation-id", "station"]);
  expect(yield* finished("verify-station-binding")).toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining("Cannot verify station enrollment"),
  });
  bind(target.ledger);
  writeFileSync(identity, `${target.authority}\n`);
  expect(yield* finished("serve")).toEqual({
    code: 1,
    stdout: "",
    stderr: "Station installation does not match this target.\n",
  });
  writeFileSync(identity, `${target.station}\n`);
  const record = join(root, "target.json");
  chmodSync(record, 0o644);
  for (const command of ["serve", "verify-station-binding"])
    expect(yield* finished(command)).toEqual({
      code: 1,
      stdout: "",
      stderr: "Cannot read the private station target.\n",
    });
  chmodSync(record, 0o600);
  expect(yield* finished("verify-station-binding")).toEqual({ code: 0, stdout: "", stderr: "" });
  const child = yield* run("serve");
  const address = yield* Effect.promise(() => firstLine(child.stdout)).pipe(
    Effect.timeout("5 seconds")
  );
  const url = new URL(address);
  expect(url.hostname).toBe("127.0.0.1");
  expect(url.pathname).toBe("/mcp");
  expect(readdirSync(dir).sort()).toEqual(["installation-id", "station"]);
  return { url, entry };
});
