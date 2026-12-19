import { expect, test } from "bun:test";
import { startFileFlureeServer } from "./fluree-file-server.ts";
import { waitForFluree } from "./fluree-listener.ts";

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
