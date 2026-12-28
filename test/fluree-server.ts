/**
 * One throwaway, in-memory Fluree server per test process, shared by every
 * suite that needs a real query engine. Like the installed server, its data and
 * admin APIs require a token signed by a key it trusts. The `fluree` binary is
 * required: without it the suites that use this fail instead of skipping.
 *
 * `bun test` runs every file in one process and does not emit the process's `exit`
 * event, so the server is stopped by `stopFlureeServer`, which test/preload.ts
 * registers as a global afterAll: it runs once, after the last test file. A test process
 * killed before then cannot run it, so the server runs under a supervisor that stops it when
 * the test process is gone ([supervised](./supervised.ts)).
 */
import type { FlureeConfig } from "@agent-bus/store/contract";
import { flureePort, waitForFluree } from "./fluree-listener.ts";
import { type Supervised, spawnSupervised } from "./supervised.ts";

export const flureeBin = Bun.which("fluree");

const command = (args: ReadonlyArray<string>, stdin?: string) => {
  const result = Bun.spawnSync([...args], {
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    stderr: "ignore",
  });
  if (!result.success) throw new Error(`${args.slice(0, 3).join(" ")} failed`);
  return result.stdout.toString().trim();
};

interface Server {
  readonly url: string;
  readonly token: string;
  readonly process: Supervised;
}

const launch = async (): Promise<Server> => {
  if (flureeBin === null) {
    throw new Error("The fluree CLI is not on PATH; the query and store suites need it.");
  }
  const key = JSON.parse(command([flureeBin, "token", "keygen", "--format", "json"])) as {
    readonly privateKey: { readonly hex: string };
    readonly did: string;
  };
  // No subject: a token naming an identity would be held to identity policies, which deny writes.
  const token = command(
    [flureeBin, "token", "create", "--private-key", "@-", "--all", "--read-all", "--write-all"],
    key.privateKey.hex
  );
  const auth = ["data", "admin"].flatMap((scope) => [
    `--${scope}-auth-mode`,
    "required",
    `--${scope}-auth-trusted-issuer`,
    key.did,
  ]);
  if (stopped) throw new Error("The shared Fluree server was stopped.");
  const port = flureePort();
  const url = `http://127.0.0.1:${port}`;
  const spawned = spawnSupervised(
    [
      flureeBin,
      "server",
      "run",
      "--memory",
      "--listen-addr",
      `127.0.0.1:${port}`,
      "--",
      "--cors-enabled=false",
      ...auth,
    ],
    { privateTmpdir: true, stdout: "ignore", stderr: "ignore" }
  );
  child = spawned;
  try {
    await waitForFluree(spawned, port, token);
    if (stopped) throw new Error("The shared Fluree server was stopped.");
    return { url, token, process: spawned };
  } catch (error) {
    await end(spawned);
    child = undefined;
    throw error;
  }
};

/** Stops one supervised server and waits until it has exited; harmless once it has. */
const end = async (proc: Supervised) => {
  proc.kill();
  await proc.exited;
};

let server: Promise<Server> | undefined;
/** The child of the launch in progress, or of the running server. */
let child: Supervised | undefined;
let stopped = false;
let stopping: Promise<void> | undefined;
let ledgers = 0;

const shared = () => {
  server ??= launch();
  return server;
};

/**
 * Stops the shared server and waits for it to exit, once per process: later calls return the
 * same stop. A launch still in progress ends its own child first; a failed launch is not
 * reported again here. After it, the server cannot be started again.
 */
export const stopFlureeServer = (): Promise<void> => {
  stopping ??= (async () => {
    stopped = true;
    await server?.catch(() => undefined);
    if (child !== undefined) await end(child);
  })();
  return stopping;
};

/**
 * The process id of the running server's supervisor, for the lifecycle regressions; the
 * server is its one child.
 */
export const flureeSupervisorPid = async () => (await shared()).process.pid;

export interface FlureeServer {
  readonly url: string;
  readonly token: string;
}

/** The shared server, started on first use. */
export const flureeServer = (): Promise<FlureeServer> => shared();

/** A config for a new, empty ledger on a started server. */
export const ledgerOn = (server: FlureeServer, name = "bus-test") => {
  ledgers += 1;
  return { url: server.url, ledger: `${name}-${process.pid}-${ledgers}:main`, token: server.token };
};

/** A config for a new, empty ledger on the shared server. */
export const freshLedger = async (name = "bus-test") => ledgerOn(await shared(), name);

/** Bypass the writer to exercise damaged history on a disposable ledger. */
type WritableLedger = FlureeConfig & { token: string };
const writeRaw = async (config: WritableLedger, action: "insert" | "update", body: unknown) => {
  const response = await fetch(
    `${config.url}/v1/fluree/${action}?ledger=${encodeURIComponent(config.ledger)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.token}` },
      body: JSON.stringify(body),
    }
  );
  await response.arrayBuffer();
  if (!response.ok) throw new Error(`raw ${action} failed (HTTP ${response.status})`);
};

export const insertRaw = (config: WritableLedger, node: unknown) =>
  writeRaw(config, "insert", node);

export const retractRaw = (config: WritableLedger, context: unknown, node: unknown) =>
  writeRaw(config, "update", { "@context": context, delete: node });

/** Sends a request to the shared server with its token, for refusal checks that bypass the bus. */
export const flureeFetch = async (path: string, init: RequestInit = {}) => {
  const running = await shared();
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${running.token}`);
  return fetch(`${running.url}${path}`, { ...init, headers });
};
