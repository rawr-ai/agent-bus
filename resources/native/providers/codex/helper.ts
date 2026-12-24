import { readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { RELEASE } from "@agent-bus/protocol/version";

/** The platform payload selected by the pinned npm launcher in a frozen install. */
export function installedCodexRoot(repo: string) {
  const launcher = createRequire(
    realpathSync(join(repo, "runtime/codex/node_modules/@openai/codex/package.json"))
  );
  const platform = launcher.resolve(
    `@openai/codex-${process.platform}-${process.arch}/package.json`
  );
  const vendor = join(dirname(platform), "vendor");
  const targets = readdirSync(vendor);
  if (targets.length !== 1) throw new Error("Expected one Codex target in the platform package");
  return join(vendor, targets[0]!);
}

export const defaultCodex = () =>
  join(
    RELEASE === "source"
      ? installedCodexRoot(join(import.meta.dir, "../../../.."))
      : join(import.meta.dir, "../runtime/codex"),
    "bin",
    process.platform === "win32" ? "codex.exe" : "codex"
  );
