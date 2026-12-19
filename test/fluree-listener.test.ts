import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFileFlureeServer } from "./fluree-file-server.ts";
import { waitForFluree } from "./fluree-listener.ts";

test("a warning before bind allows another inspection without authorizing a request", () => {
  const root = mkdtempSync(join(tmpdir(), "fluree-listener-"));
  try {
    writeFileSync(
      join(root, "lsof"),
      `#!/bin/sh
if [ ! -e seen ]; then
  echo "lsof: WARNING: cannot stat a mounted volume" >&2
  : > seen
  exit 1
fi
echo retry >> seen
echo R123
echo n127.0.0.1:47891
`,
      { mode: 0o700 }
    );
    // Isolate PATH and the fetch tripwire from every other test in this process.
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { waitForFluree } from ${JSON.stringify(join(import.meta.dir, "fluree-listener.ts"))};
        globalThis.fetch = () => process.exit(82);
        try { await waitForFluree({ pid: 456, exitCode: null }, 47891, "disposable"); }
        catch (error) {
          if (error.message.includes("belongs to another process")) process.exit(0);
        }
        process.exit(81);`,
      ],
      { cwd: root, env: { HOME: root, PATH: root }, timeout: 3000 }
    );
    expect(result.exitCode).toBe(0);
    expect(readFileSync(join(root, "seen"), "utf8")).toBe("retry\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup sends no request to a different listener on the selected port", async () => {
  let requests = 0;
  const other = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests++;
      return new Response(null, { status: request.headers.has("authorization") ? 200 : 401 });
    },
  });
  try {
    // The listener runs in the test process itself. The fixture expects its child.
    await expect(
      waitForFluree({ pid: process.pid, exitCode: null }, Number(other.url.port), "disposable")
    ).rejects.toThrow("belongs to another process");
    expect(requests).toBe(0);
  } finally {
    other.stop(true);
  }
});

test("the route stays closed through a failed restart and a competing replacement bind", async () => {
  const fluree = Bun.which("fluree");
  if (!fluree) throw new Error("Missing Fluree executable.");
  const server = await startFileFlureeServer(fluree);
  try {
    const read = () => server.fetch(`${server.url}/health`);
    const initial = await read();
    expect(initial.ok).toBe(true);
    await initial.body?.cancel();
    const failed = server.restart("/usr/bin/false");
    await expect(read()).rejects.toThrow("endpoint is closed");
    await expect(failed).rejects.toThrow("supervisor exited");
    let requests = 0;
    const other = Bun.serve({
      hostname: "127.0.0.1",
      port: Number(new URL(server.url).port),
      fetch() {
        requests++;
        return new Response();
      },
    });
    try {
      await expect(read()).rejects.toThrow("endpoint is closed");
      // This time the competing listener already owns the port when startup begins.
      const competing = server.restart(fluree);
      await expect(read()).rejects.toThrow("endpoint is closed");
      await expect(competing).rejects.toThrow("belongs to another process");
      await expect(read()).rejects.toThrow("endpoint is closed");
      expect(requests).toBe(0);
    } finally {
      other.stop(true);
    }
  } finally {
    await server.stop();
  }
}, 20_000);
