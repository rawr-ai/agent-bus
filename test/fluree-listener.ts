import type { Supervised } from "./supervised.ts";

/** Let the OS choose a loopback port. Only the child's later bind establishes ownership. */
export const flureePort = () => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    return probe.port;
  } finally {
    probe.stop(true);
  }
};

type Supervisor = Pick<Supervised, "pid" | "exitCode">;

// spawnSupervised runs the foreground server as its only child. Never probe a
// competing listener, even during a restart on the same port.
const listening = (supervisor: Supervisor, port: number) => {
  if (supervisor.exitCode !== null) throw new Error("The Fluree supervisor exited during startup.");
  const seen = Bun.spawnSync(["lsof", "-nP", "-R", `-iTCP:${port}`, "-sTCP:LISTEN", "-FRn"], {
    timeout: 2_000,
  });
  // A filesystem warning can accompany a no-match result. Keep waiting within
  // the startup deadline. Only a positively attributed socket permits a request.
  if (seen.exitCode === 1 && !seen.stdout.length) return false;
  if (!seen.success) throw new Error("Cannot check the disposable Fluree listener.");
  const fields = seen.stdout.toString().trim().split("\n");
  const parents = fields.filter((field) => field.startsWith("R"));
  const addresses = fields.filter((field) => field.startsWith("n"));
  if (
    parents.length !== 1 ||
    parents[0] !== `R${supervisor.pid}` ||
    addresses.length !== 1 ||
    addresses[0] !== `n127.0.0.1:${port}`
  ) {
    throw new Error("The disposable Fluree listener belongs to another process.");
  }
  return true;
};

export const waitForFluree = async (supervisor: Supervisor, port: number, token: string) => {
  const status = async (headers: Record<string, string>) => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/fluree/ledgers`, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(1_000),
    });
    await response.body?.cancel();
    return response.status;
  };
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (listening(supervisor, port)) {
      if (
        (await status({})) === 401 &&
        listening(supervisor, port) &&
        (await status({ authorization: `Bearer ${token}` })) === 200 &&
        listening(supervisor, port)
      )
        return;
      throw new Error("The disposable Fluree server failed its authentication checks.");
    }
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for the disposable Fluree listener.");
};
