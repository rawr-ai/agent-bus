/**
 * Qualify Desktop handback on empty synthetic threads. Both app-servers run under
 * supervisors in the same private home. A competing writer is the release oracle.
 * No real queue, login, turn or network service is involved.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Duration, Effect } from "effect";
import { daemonBorrower } from "../../resources/native/providers/codex/connections.ts";
import { spawnSupervised } from "../../test/supervised.ts";

const within = async <T>(reply: Promise<T>, method: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reply,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${method} timed out`)), 8_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const until = async (condition: () => boolean | Promise<boolean>, label: string) => {
  const start = performance.now();
  while (!(await condition())) {
    if (performance.now() - start > 10_000) throw new Error(label);
    await Bun.sleep(100);
  }
  return Math.round(performance.now() - start);
};

const listen = (home: string, binary: string, name: string) => {
  const socket = join(home, name);
  // Codex can symlink the requested path to a short, hashed Unix socket.
  const actual = `/private/tmp/codex-daemon-${process.getuid!()}/${Bun.SHA256.hash(socket, "hex")}`;
  const policy = `(version 1)(allow default)(deny network*)
    (allow network* (local unix-socket (literal "${actual}")) (local unix-socket (literal "${socket}")))`;
  const child = spawnSupervised(
    [
      "/usr/bin/sandbox-exec",
      "-p",
      policy,
      binary,
      "app-server",
      "--listen",
      `unix://${socket}`,
      "--disable",
      "plugins",
      "-c",
      'cli_auth_credentials_store="file"',
      "-c",
      "thread_unload_delay_secs=30",
    ],
    {
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, TMPDIR: home },
      stdout: "ignore",
      stderr: "ignore",
    }
  );
  return { socket, child };
};

const connect = (socket: string) => new WebSocket(`ws+unix://${socket}:/rpc`);

/** Independent, sequential RPC client. A refusal only counts if Codex names an active writer. */
const client = async (socket: string, home: string, clients: WebSocket[]) => {
  const ws = connect(socket);
  clients.push(ws);
  await within(
    new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("private socket failed"));
    }),
    "connect"
  );
  let serial = 0;
  const held = new Error("active writer");
  const call = (method: string, params: object) =>
    within(
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = ++serial;
        ws.onmessage = ({ data }) => {
          const reply = JSON.parse(String(data));
          if (reply.id !== id || reply.method !== undefined) return;
          if (reply.error?.message?.includes("already has an active writer")) reject(held);
          else if (reply.error || !reply.result) reject(new Error(`${method} refused`));
          else resolve(reply.result);
        };
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      }),
      method
    );
  const init = await call("initialize", {
    clientInfo: { name: "agent-bus-handback", version: "0" },
  });
  if (init.codexHome !== home) throw new Error("private app-server opened another home");
  ws.send(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }));
  return {
    async resume(threadId: string, expected: "held" | "loaded") {
      try {
        const { thread } = await call("thread/resume", {
          threadId,
          excludeTurns: true,
          config: { thread_unload_delay_secs: 2 },
        });
        if ((thread as { id?: unknown })?.id !== threadId || expected !== "loaded")
          throw new Error("unexpected writer acquisition");
      } catch (error) {
        if (error !== held || expected !== "held") throw error;
      }
    },
    async unsubscribe(threadId: string, expected: "unsubscribed" | "notSubscribed") {
      if ((await call("thread/unsubscribe", { threadId })).status !== expected)
        throw new Error("unexpected subscription state");
    },
    async listed(threadId: string) {
      const page = await call("thread/loaded/list", { cursor: null, limit: 100 });
      if (!Array.isArray(page.data) || page.nextCursor != null)
        throw new Error("incomplete private residency listing");
      return page.data.includes(threadId);
    },
  };
};

/** Withhold just one confirmed, correctly addressed resume reply. Forward the unsubscribe. */
const loseReply = (home: string, target: string, threadId: string) => {
  const socket = join(home, "relay.sock");
  const trace = { connections: 0, resumes: 0, hidden: 0, removals: 0, closed: false };
  const upstream = connect(target);
  const ready = new Promise<void>((resolve, reject) => {
    upstream.onopen = () => resolve();
    upstream.onerror = () => reject(new Error("private relay failed"));
  });
  let resume: number | undefined;
  let unsubscribe: number | undefined;
  const relay = Bun.serve({
    unix: socket,
    fetch: (request, server) =>
      server.upgrade(request) ? undefined : new Response("bad upgrade", { status: 400 }),
    websocket: {
      open(ws) {
        trace.connections++;
        upstream.onmessage = ({ data }) => {
          const r = JSON.parse(String(data));
          if (r.method === undefined && typeof r.id === "number") {
            if (r.id === resume && r.result?.thread?.id === threadId && !r.error) {
              trace.hidden++;
              return;
            }
            if (r.id === unsubscribe && r.result?.status === "unsubscribed" && !r.error)
              trace.removals++;
          }
          ws.send(String(data));
        };
      },
      message(_ws, data) {
        const m = JSON.parse(String(data));
        if (m.method === "thread/resume") {
          trace.resumes++;
          if (m.params?.threadId === threadId) resume = m.id;
        }
        if (m.method === "thread/unsubscribe" && m.params?.threadId === threadId)
          unsubscribe = m.id;
        upstream.send(String(data));
      },
      close() {
        trace.closed = true;
        // Keep the real upstream connection open. Only a successful unsubscribe can free the writer.
      },
    },
  });
  return {
    socket,
    ready,
    trace,
    async close() {
      upstream.terminate();
      await relay.stop(true);
    },
  };
};

export const qualifyHandback = async (
  binary: string,
  desktop: string,
  synthetic: (home: string) => { threadId: string }
) => {
  const home = mkdtempSync("/private/tmp/ab-release-");
  const children: ReturnType<typeof listen>[] = [];
  const sockets: WebSocket[] = [];
  let relay: ReturnType<typeof loseReply> | undefined;
  try {
    const cold = synthetic(home).threadId;
    const lost = synthetic(home).threadId;
    const resident = synthetic(home).threadId;
    const local = synthetic(home).threadId;
    const daemon = listen(home, binary, "daemon.sock");
    children.push(daemon);
    const other = listen(home, desktop, "local.sock");
    children.push(other);
    await until(
      () => children.every(({ socket }) => existsSync(socket)),
      "private app-server did not start"
    );
    const owner = await client(daemon.socket, home, sockets);
    const observer = await client(daemon.socket, home, sockets);
    const competing = await client(other.socket, home, sockets);
    const proxy = loseReply(home, daemon.socket, lost);
    relay = proxy;
    await within(proxy.ready, "relay");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          const start = Effect.die("qualification must not start a managed daemon");
          const bus = daemonBorrower({ home, socket: daemon.socket, start, scope });
          const delayed = daemonBorrower({
            home,
            socket: proxy.socket,
            start,
            scope,
            timeout: Duration.seconds(1),
            grace: Duration.millis(250),
          });
          yield* Effect.promise(() => competing.resume(local, "loaded"));
          if ((yield* bus.borrow(local)) !== "held") throw new Error("Bus raced a local writer");
          yield* Effect.promise(() => owner.resume(resident, "loaded"));
          if ((yield* bus.borrow(resident)) !== "resident")
            throw new Error("Bus resumed a resident thread");
          yield* Effect.promise(() => observer.unsubscribe(resident, "notSubscribed"));
          if ((yield* bus.borrow(cold)) !== "loaded") throw new Error("cold borrow failed");
          const started = performance.now();
          yield* Effect.promise(() => competing.resume(cold, "held"));
          const missed = yield* Effect.result(delayed.borrow(lost));
          if (
            missed._tag !== "Failure" ||
            !missed.failure.message.startsWith("no answer within") ||
            proxy.trace.hidden !== 1
          )
            throw new Error("relay did not withhold a successful resume");
          yield* Effect.promise(async () => {
            await competing.resume(lost, "held");
            await until(() => proxy.trace.closed, "Bus retained a silent subscription socket");
            const { connections, resumes, removals } = proxy.trace;
            if (connections !== 1 || resumes !== 1 || removals !== 1 || delayed.blocked?.(lost))
              throw new Error("lost reply did not lead to exactly one confirmed unsubscribe");
            const released = async (threadId: string) => {
              await until(
                async () => !(await observer.listed(threadId)),
                "private writer did not release"
              );
              await competing.resume(threadId, "loaded");
              return Math.round(performance.now() - started);
            };
            const ordinary = await released(cold);
            const withheld = await released(lost);
            // A different subscriber must keep its writer even past its short idle delay.
            await competing.resume(resident, "held");
            await owner.unsubscribe(resident, "unsubscribed");
            await released(resident);
            console.log(
              `Codex handback in ms from cold borrow: normal ${ordinary}, withheld ${withheld}. Other subscriber retained its writer until unsubscribe.`
            );
          });
        })
      )
    );
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const { child } of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map(({ child }) => child.exited));
    await relay?.close();
    rmSync(home, { recursive: true, force: true });
  }
};
