import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultCodex } from "@agent-bus/native/providers/codex/helper";
import pkg from "../runtime/codex/package.json";

const home = mkdtempSync(join(tmpdir(), "agent-bus-codex-"));
try {
  const run = (args: string[]) => {
    const result = Bun.spawnSync([defaultCodex(), ...args], {
      env: { HOME: home, CODEX_HOME: home },
    });
    if (!result.success) throw new Error(`codex ${args.join(" ")} exited ${result.exitCode}`);
    return result.stdout.toString().trim();
  };
  const pin = pkg.dependencies["@openai/codex"];
  if (!/^\d+\.\d+\.\d+$/.test(pin) || run(["--version"]) !== `codex-cli ${pin}`)
    throw new Error("expected the pinned stable Codex binary");
  run(["app-server", "generate-json-schema", "--experimental", "--out", home]);
  const schema = JSON.parse(readFileSync(join(home, "ClientRequest.json"), "utf8"));
  const methods = new Set(
    schema.oneOf.flatMap(
      (request: { properties: { method: { enum: string[] } } }) => request.properties.method.enum
    )
  );
  for (const method of [
    "initialize",
    "thread/queue/list",
    "thread/queue/add",
    "thread/queue/delete",
    "thread/read",
    "thread/loaded/list",
    "thread/resume",
    "thread/unsubscribe",
  ])
    if (!methods.has(method)) throw new Error(`Codex ${pin} lacks ${method}`);
  const queueHome = join(home, "queue");
  mkdirSync(queueHome);
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "fixtures/qualify-codex-queue.ts"),
      queueHome,
      defaultCodex(),
      ...process.argv.slice(2),
    ],
    { env: { HOME: queueHome, CODEX_HOME: queueHome }, stdout: "inherit", stderr: "inherit" }
  );
  if (!result.success) throw new Error("Codex queue, owner-scope or handback qualification failed");
  console.log(`Codex ${pin} exposes the Bus app-server methods`);
} finally {
  rmSync(home, { recursive: true, force: true });
}
