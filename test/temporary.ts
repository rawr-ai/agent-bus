import { onTestFinished } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Allocate inside a test. Its afterEach hooks dispose runtimes before this cleanup. */
export const testDirectory = (prefix: string) => {
  const dir = mkdtempDisposableSync(join(tmpdir(), prefix));
  onTestFinished(() => dir.remove());
  return dir.path;
};
