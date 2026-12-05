import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { appServerQueue } from "../../src/codex.ts";

const home = process.env.CODEX_HOME;
if (!home || process.env.HOME !== home || home !== process.argv[2])
  throw new Error("expected a private qualification home");
const threadId = Bun.randomUUIDv7();
const timestamp = new Date().toISOString();
const date = timestamp.slice(0, 10);
const directory = join(home, "sessions", ...date.split("-"));
mkdirSync(directory, { recursive: true });
const path = join(
  directory,
  `rollout-${timestamp.slice(0, 19).replaceAll(":", "-")}-${threadId}.jsonl`
);
writeFileSync(
  path,
  JSON.stringify({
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
  }) + "\n"
);
const binaries = process.argv.slice(3);
for (const [index, binary] of binaries.entries()) {
  const text = "Agent Bus queue qualification";
  const posted = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* appServerQueue(binary);
        if ((yield* writer.list(threadId)).length !== 0) throw new Error("expected an empty queue");
        const item = yield* writer.add(threadId, text);
        if (!item.id || !item.clientUserMessageId || item.text !== text)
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
        const reader = yield* appServerQueue(binaries[(index + 1) % binaries.length]!);
        const [listed] = yield* reader.list(threadId);
        if (
          listed?.id !== posted.id ||
          listed.clientUserMessageId !== posted.clientUserMessageId ||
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
