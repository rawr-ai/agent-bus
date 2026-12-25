import { cp, mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { localToolEnvironment } from "./tool-environment.ts";

// Mutation experiments run on disposable source, never the live checkout.
const source = resolve(import.meta.dir, "..");
const sandbox = await mkdtemp(join(tmpdir(), "agent-bus-nx-"));
type Run = { output: string; code: number; elapsed: number };
const receipts: Array<{ check: string; elapsedMs: number }> = [];
const assert = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message);
};
async function run(args: string[]): Promise<Run> {
  const start = performance.now();
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "scripts/local-tool.ts", "nx", ...args],
    {
      cwd: sandbox,
      env: localToolEnvironment(process.env),
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const [code, out, err] = await Promise.all([child.exited, stdout, stderr]);
  return { output: out + err, code, elapsed: performance.now() - start };
}
async function expectRun(check: string, args: string[], expectation: "hit" | "miss" | "fail") {
  const result = await run(args);
  if (expectation === "fail") assert(result.code !== 0, `${check}: unexpected success`);
  else {
    assert(result.code === 0, `${check}: ${result.output}`);
    const hit = /Cache:\s+1\/1 hit/.test(result.output);
    assert(
      expectation === "hit" ? hit : !hit,
      `${check}: incorrect cache outcome: ${result.output}`
    );
  }
  receipts.push({ check, elapsedMs: Math.round(result.elapsed) });
}
async function inventory(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const values: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = `${prefix}${entry.name}`;
    if (entry.isDirectory())
      values.push(...(await inventory(join(dir, entry.name), `${relative}/`)));
    else
      values.push(`${relative}:${Bun.hash(await Bun.file(join(dir, entry.name)).arrayBuffer())}`);
  }
  return values;
}
try {
  const rootFiles = (await readdir(source)).filter((name) =>
    /^(?:package\.json|bun\.lock|bunfig\.toml|nx\.json|project\.json|biome\.json|\.editorconfig|\.gitignore|tsconfig(?:\.[\w-]+)?\.json)$/.test(
      name
    )
  );
  const workspaces = [
    "services/viewer",
    "resources/pages",
    "resources/store",
    "packages/history-contract",
    "packages/viewer-contract",
    "packages/protocol",
  ];
  for (const name of [
    ...rootFiles,
    "apps/viewer",
    "plugins/web/app/viewer",
    "plugins/server/internal/viewer",
    "services/bus",
    ...workspaces,
    "test",
    "tests",
    "scripts",
    "stories",
    ".storybook",
  ]) {
    await cp(join(source, name), join(sandbox, name), {
      recursive: true,
      filter: (path) => !path.endsWith("/node_modules"),
    });
  }
  // Keep workspace resolution inside the sandbox. A shared node_modules root
  // would quietly compile the original viewer and pages instead of the copies.
  const modules = join(sandbox, "node_modules");
  await mkdir(join(modules, "@agent-bus"), { recursive: true });
  for (const name of await readdir(join(source, "node_modules"))) {
    if (name === "@agent-bus" || (name.startsWith(".") && name !== ".bin")) continue;
    await symlink(join(source, "node_modules", name), join(modules, name), "dir");
  }
  for (const workspace of workspaces) {
    await symlink(
      join(sandbox, workspace),
      join(modules, "@agent-bus", basename(workspace)),
      "dir"
    );
  }
  const busModules = "services/bus/node_modules";
  await mkdir(join(sandbox, busModules), { recursive: true });
  await symlink(join(source, busModules, "sparqljs"), join(sandbox, busModules, "sparqljs"), "dir");
  const viewerModules = "services/viewer/node_modules";
  await mkdir(join(sandbox, viewerModules), { recursive: true });
  await symlink(join(source, viewerModules, "@orpc"), join(sandbox, viewerModules, "@orpc"), "dir");
  const target = ["run", "agent-bus:viewer-build", "--output-style=static"];
  await expectRun("viewer cold miss", target, "miss");
  await expectRun("viewer warm hit", target, "hit");
  const initial = await inventory(join(sandbox, "dist/viewer"));
  await rm(join(sandbox, "dist/viewer"), { recursive: true });
  await expectRun("viewer restores deleted output", target, "hit");
  assert(
    JSON.stringify(await inventory(join(sandbox, "dist/viewer"))) === JSON.stringify(initial),
    "restored output differs"
  );
  const cssPath = join(sandbox, "plugins/web/app/viewer/src/browser/conversation.css");
  const css = await Bun.file(cssPath).text();
  await Bun.write(cssPath, `${css}\n/* cache qualification sentinel */\n`);
  await expectRun("CSS invalidates viewer build", target, "miss");
  const wirePath = join(sandbox, "packages/protocol/src/wire.ts");
  const wire = await Bun.file(wirePath).text();
  await Bun.write(wirePath, `${wire}\n// wire cache sentinel\n`);
  await expectRun("service wire invalidates viewer build", target, "miss");
  // Exercise the copied wire contract used by both the viewer and the catalogue.
  const argsPath = join(sandbox, "packages/history-contract/src/index.ts");
  const args = await Bun.file(argsPath).text();
  await Bun.write(argsPath, `${args}\n// shared arguments viewer sentinel\n`);
  await expectRun("shared history args invalidate viewer build", target, "miss");
  const unitTarget = ["run", "agent-bus:test-viewer-unit", "--output-style=static"];
  await expectRun("unit cold miss", unitTarget, "miss");
  await expectRun("unit warm hit", unitTarget, "hit");
  await Bun.write(cssPath, `${css}\n/* independent CSS sentinel */\n`);
  await expectRun("CSS does not invalidate pure units", unitTarget, "hit");
  const modelPath = join(
    sandbox,
    "plugins/web/app/viewer/src/browser/features/conversations/model.ts"
  );
  const model = await Bun.file(modelPath).text();
  await Bun.write(modelPath, `${model}\nthrow new Error("synthetic cache falsifier");\n`);
  await expectRun("model change misses and fails units", unitTarget, "fail");
  await Bun.write(modelPath, model);
  await expectRun("restored model reuses correct prior result", unitTarget, "hit");
  const lockPath = join(sandbox, "bun.lock");
  const lock = await Bun.file(lockPath).text();
  await Bun.write(lockPath, `${lock}\n`);
  await expectRun("lock bytes invalidate units", unitTarget, "miss");
  await Bun.write(lockPath, lock);
  const schemaPath = join(sandbox, "packages/viewer-contract/src/public.ts");
  const schema = await Bun.file(schemaPath).text();
  await Bun.write(schemaPath, `${schema}\n// schema cache sentinel\n`);
  await expectRun("public schema invalidates units", unitTarget, "miss");
  await Bun.write(schemaPath, schema);
  await Bun.write(argsPath, `${args}\n// shared arguments unit sentinel\n`);
  await expectRun("shared history args invalidate units", unitTarget, "miss");
  const protocolPath = join(sandbox, "packages/protocol/src/messages.ts");
  const protocol = await Bun.file(protocolPath).text();
  await Bun.write(protocolPath, protocol + '\nthrow new Error("synthetic protocol falsifier");\n');
  await expectRun("protocol change invalidates and fails units", unitTarget, "fail");
  await Bun.write(protocolPath, protocol);
  await expectRun("restored protocol reuses the prior unit result", unitTarget, "hit");
  for (const [label, file] of [
    ["request origin", "resources/store/observation.ts"],
    ["store contract", "resources/store/contract.ts"],
    ["entry identity", "services/bus/src/service/model/policy/entry-identity.ts"],
    ["activity read", "services/bus/src/service/model/policy/activity-read.ts"],
    ["page fixtures", "test/bus-pages.ts"],
    ["presence fixtures", "test/presence-tree.ts"],
  ] as const) {
    const path = join(sandbox, file);
    const original = await Bun.file(path).text();
    await Bun.write(path, original + '\nthrow new Error("synthetic dependency falsifier");\n');
    await expectRun(`${label} changes invalidate and fail viewer units`, unitTarget, "fail");
    await Bun.write(path, original);
    await expectRun(`restored ${label} reuses prior viewer units`, unitTarget, "hit");
  }
  const projectionPath = join(
    sandbox,
    "services/viewer/src/service/modules/observations/model/policy/projection.ts"
  );
  await Bun.write(
    projectionPath,
    (await Bun.file(projectionPath).text()) + "\n// service projection sentinel\n"
  );
  await expectRun("service projection invalidates units", unitTarget, "miss");
  // bunfig.toml preloads this into every bun test run, the units included.
  const preloadPath = join(sandbox, "test/preload.ts");
  const preload = await Bun.file(preloadPath).text();
  await Bun.write(preloadPath, `${preload}\nthrow new Error("synthetic preload falsifier");\n`);
  await expectRun("test preload change misses and fails units", unitTarget, "fail");
  await Bun.write(preloadPath, preload);
  await expectRun("restored preload reuses correct prior result", unitTarget, "hit");
  const storyTarget = ["run", "agent-bus:storybook-build", "--output-style=static"];
  await expectRun("Storybook cold miss", storyTarget, "miss");
  await expectRun("Storybook warm hit", storyTarget, "hit");
  const stories = await inventory(join(sandbox, "dist/storybook"));
  await rm(join(sandbox, "dist/storybook"), { recursive: true });
  await expectRun("Storybook restores deleted output", storyTarget, "hit");
  assert(
    JSON.stringify(await inventory(join(sandbox, "dist/storybook"))) === JSON.stringify(stories),
    "restored Storybook output differs"
  );
  await Bun.write(argsPath, `${args}\n// shared arguments Storybook sentinel\n`);
  await expectRun("shared history args invalidate Storybook", storyTarget, "miss");
  await Bun.write(
    join(sandbox, "vite.config.ts"),
    'throw new Error("synthetic root Vite config must not load");\n'
  );
  await Bun.write(
    join(sandbox, "postcss.config.cjs"),
    'throw new Error("synthetic root PostCSS config must not load");\n'
  );
  await expectRun("dedicated workbench ignores hostile root configs", storyTarget, "miss");
  const selected = await run([
    "show",
    "projects",
    "--affected",
    "--files=plugins/web/app/viewer/src/browser/conversation.css",
    "--json",
  ]);
  assert(
    selected.code === 0 && JSON.parse(selected.output).includes("@agent-bus/plugin-viewer-web"),
    "affected CSS project was not selected"
  );
  receipts.push({
    check: "CSS affected selects the browser plugin",
    elapsedMs: Math.round(selected.elapsed),
  });
  const envPath = join(sandbox, ".env");
  await Bun.write(
    envPath,
    "NX_CLOUD_ACCESS_TOKEN=SYNTHETIC_ONLY\nNODE_OPTIONS=--require=synthetic-missing-file\n"
  );
  const denied = await run(["show", "project", "agent-bus", "--json"]);
  assert(
    denied.code !== 0 &&
      denied.output.includes("Tool refused") &&
      !denied.output.includes("SYNTHETIC_ONLY"),
    "dotenv preflight did not refuse safely before Nx"
  );
  receipts.push({ check: "dotenv refused before Nx", elapsedMs: Math.round(denied.elapsed) });
  console.log(JSON.stringify({ passed: true, receipts }, null, 2));
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
