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
  const probe = Effect.scoped(
    Effect.gen(function* () {
      const queue = yield* appServerQueue(binary);
      const text = "Agent Bus queue qualification";
      if ((yield* queue.list(threadId)).length !== 0) throw new Error("expected an empty queue");
      const posted = yield* queue.add(threadId, text);
      const reader = yield* appServerQueue(binaries[(index + 1) % binaries.length]!);
      const [listed] = yield* reader.list(threadId);
      if (
        !posted.id ||
        !posted.clientUserMessageId ||
        listed?.id !== posted.id ||
        listed.text !== text
      )
        throw new Error("queue item did not round trip");
      if ((yield* queue.rollout(threadId)).path !== realpathSync(path))
        throw new Error("unexpected rollout path");
      if (
        !(yield* reader.remove(threadId, posted.id)) ||
        (yield* queue.list(threadId)).length !== 0
      )
        throw new Error("queue item was not removed");
    })
  );
  await Effect.runPromise(probe);
}
