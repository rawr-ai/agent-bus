import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import {
  appServerQueue,
  codexConnections,
} from "../../resources/native/providers/codex/connections.ts";
import { validToken } from "../../services/bus/src/service/modules/wake/model/policy/inventory.ts";
import { qualifyHandback } from "./qualify-codex-handback.ts";

const home = process.env.CODEX_HOME;
if (!home || process.env.HOME !== home || home !== process.argv[2])
  throw new Error("expected a private qualification home");
// This fixture has HOME === CODEX_HOME, so the writer's default home is distinct.
mkdirSync(join(home, ".codex"));
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const route = codexConnections(join(home, "unused"), yield* Effect.scope);
      const queue = yield* Effect.result(route.openQueue);
      const borrow = yield* Effect.result(route.daemon.borrow("synthetic"));
      for (const result of [queue, borrow]) {
        if (result._tag !== "Failure" || !result.failure.message.includes("CODEX_HOME"))
          throw new Error("writer did not refuse conflicting Codex homes before native work");
      }
    })
  )
);

const syntheticRollout = (home: string) => {
  const threadId = Bun.randomUUIDv7();
  const timestamp = new Date().toISOString();
  const directory = join(home, "sessions", ...timestamp.slice(0, 10).split("-"));
  mkdirSync(directory, { recursive: true });
  const path = join(
    directory,
    `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${threadId}.jsonl`
  );
  writeFileSync(
    path,
    `${JSON.stringify({
      timestamp,
      type: "session_meta",
      payload: {
        id: threadId,
        timestamp,
        cwd: home,
        originator: "codex_cli_rs",
        cli_version: "0.0.0",
        source: "cli",
        model_provider: "openai",
        base_instructions: { text: "qualification" },
      },
    })}\n`,
    { flag: "wx" }
  );
  return { threadId, path };
};

const binaries = process.argv.slice(3);
const pinned = binaries[0];
if (!pinned) throw new Error("expected the pinned qualification binary");

// Keep the observer's oracle independent of the Bus's queue and rollout projections.
const stdio = (binary: string, home: string) => {
  const child = Bun.spawn(
    [
      "/usr/bin/sandbox-exec",
      "-p",
      "(version 1)(allow default)(deny network*)",
      binary,
      "app-server",
      "--disable",
      "plugins",
      "-c",
      'cli_auth_credentials_store="file"',
    ],
    {
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, TMPDIR: home },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    }
  );
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let sequence = 0;
  const send = (message: object) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    return child.stdin.flush();
  };
  return {
    send,
    async request(method: string, params: object) {
      const id = ++sequence;
      const readReply = async () => {
        await send({ id, method, params });
        for (;;) {
          const end = buffer.indexOf("\n");
          if (end < 0) {
            const { done, value } = await reader.read();
            if (done) throw new Error(`${method}: qualification app-server closed its replies`);
            buffer += value;
            if (buffer.length > 1_048_576)
              throw new Error(`${method}: qualification reply too large`);
            continue;
          }
          const reply = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (reply.id !== id || reply.method !== undefined) continue;
          if (reply.error !== undefined || reply.result == null)
            throw new Error(`${method}: qualification RPC refused`);
          return reply.result;
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          readReply(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`${method}: qualification RPC timed out`)),
              6000
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      child.stdin.end();
      if (!(await Promise.race([child.exited.then(() => true), Bun.sleep(1000).then(() => false)])))
        child.kill("SIGKILL");
      await child.exited;
      await reader.cancel();
    },
  };
};

if (process.platform === "darwin") {
  const isolated = join(home, "owner-scope");
  mkdirSync(isolated, { mode: 0o700 });
  const scopeHome = realpathSync(isolated);
  const { threadId, path } = syntheticRollout(scopeHome);
  const readers: Array<ReturnType<typeof stdio>> = [];
  const connect = async () => {
    const server = stdio(pinned, scopeHome);
    readers.push(server);
    const result = await server.request("initialize", {
      clientInfo: { name: "agent-bus-owner-scope", version: "0" },
      capabilities: { experimentalApi: true },
    });
    if (result.codexHome !== scopeHome)
      throw new Error("qualification app-server opened another home");
    await server.send({ method: "initialized" });
    return server;
  };
  try {
    const owner = await connect();
    const observer = await connect();
    const queueIsEmpty = async () => {
      const queue = await owner.request("thread/queue/list", { threadId, limit: 1, cursor: null });
      if (!Array.isArray(queue.data) || queue.data.length !== 0 || queue.nextCursor != null)
        throw new Error("expected the synthetic owner queue to be empty");
    };
    const status = async (server: typeof owner) => {
      const { thread } = await server.request("thread/read", { threadId, includeTurns: false });
      if (thread?.id !== threadId || thread.path !== path)
        throw new Error("qualification reply did not identify the synthetic rollout");
      return thread.status?.type;
    };
    const listed = async (server: typeof owner) => {
      const page = await server.request("thread/loaded/list", { cursor: null, limit: 100 });
      if (!Array.isArray(page.data) || page.nextCursor != null)
        throw new Error("expected a complete loaded-thread page");
      return page.data.includes(threadId);
    };
    await queueIsEmpty();
    if (await listed(owner)) throw new Error("a queued-only observer loaded the thread");
    await owner.request("thread/resume", { threadId });
    if (!(await listed(owner)) || (await listed(observer)))
      throw new Error("loaded-thread listing did not distinguish the owner from an observer");
    if (
      (await status(owner)) !== "idle" ||
      (await status(observer)) !== "notLoaded" ||
      (await status(owner)) !== "idle"
    )
      throw new Error("owner and independent observer did not report idle / notLoaded / idle");
    await queueIsEmpty();
    console.log("Codex owner scope: idle / notLoaded / idle on the same synthetic thread");
  } finally {
    await Promise.all(readers.map((reader) => reader.close()));
  }
  for (const [index, binary] of binaries.entries())
    await qualifyHandback(binary, binaries[(index + 1) % binaries.length]!, syntheticRollout);
}

const { threadId, path } = syntheticRollout(home);
for (const [index, binary] of binaries.entries()) {
  const text = "Agent Bus queue qualification";
  const posted = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* appServerQueue(binary, realpathSync(home));
        if ((yield* writer.list(threadId)).length !== 0) throw new Error("expected an empty queue");
        const item = yield* writer.add(threadId, text);
        if (
          !validToken(item.id) ||
          !validToken(item.clientUserMessageId) ||
          item.id === item.clientUserMessageId ||
          item.text !== text
        )
          throw new Error("unexpected queue add result");
        const stored = yield* writer.rollout(threadId);
        if (
          stored.path !== realpathSync(path) ||
          !["legacy", "paginated"].includes(String(stored.historyMode))
        )
          throw new Error("unexpected rollout");
        return { id: item.id, clientUserMessageId: item.clientUserMessageId };
      })
    )
  );
  // The producer has exited before a fresh reader opens the queue.
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const reader = yield* appServerQueue(
          binaries[(index + 1) % binaries.length]!,
          realpathSync(home)
        );
        const items = yield* reader.list(threadId);
        const [listed] = items;
        if (
          items.length !== 1 ||
          listed?.id !== posted.id ||
          listed.clientUserMessageId !== posted.clientUserMessageId ||
          !listed.plainText ||
          listed.text !== text
        )
          throw new Error("queue item did not round trip");
        if (
          !(yield* reader.remove(threadId, posted.id)) ||
          (yield* reader.list(threadId)).length !== 0
        )
          throw new Error("queue item was not removed");
      })
    )
  );
}
