import type { RetainedCodex } from "@agent-bus/native/contract";
import { Effect } from "effect";
import type { SenderFact } from "./inventory";
import type { SenderPeer } from "./sender";

const turnKey = (threadId: string, turnId: string) => JSON.stringify([threadId, turnId]);

/** The owner supplies current authority and the whole roster, including implicit children.
 * Inspect only the threads in this sender's journal. Nothing comes from the switch request. */
export function retainedPeer(
  native: RetainedCodex,
  current: SenderPeer["current"],
  unprovenRoutes: () => number | null
): SenderPeer {
  return {
    admission: native.admission,
    openQueue: native.openQueue,
    current: () => {
      const view = current();
      return view?.ownerId === native.ownerId ? view : undefined;
    },
    inspect: (sent, unchanged) =>
      Effect.gen(function* () {
        const clients = new Map<string, string>();
        const queues = new Map<string, string>();
        const executions = new Map<string, (typeof sent)[number]>();
        const threads = new Set<string>();
        for (const row of sent) {
          threads.add(row.threadId);
          clients.set(row.clientUserMessageId, row.operationId);
          if (row.queueId) queues.set(row.queueId, row.operationId);
          if (row.execution) executions.set(turnKey(row.threadId, row.execution.turnId), row);
        }
        const observations: SenderFact[] = [];
        let complete = true;
        for (const threadId of threads) {
          const { pending, turns } = yield* native.inspect(threadId, unchanged);
          // Keep all sightings, including reused physical IDs with a different client.
          // The inventory checks duplicates, edits and queue/turn overlap together.
          for (const item of pending) {
            const operationId =
              queues.get(item.id ?? "") ?? clients.get(item.clientUserMessageId ?? "");
            if (operationId) observations.push({ operationId, threadId, kind: "pending", item });
          }
          for (const { turnId, status, completedAt, users } of turns) {
            const expected = executions.get(turnKey(threadId, turnId));
            let found = false;
            for (const { itemId, clientId, text, plainText } of users) {
              const operationId =
                expected?.execution?.itemId === itemId
                  ? expected.operationId
                  : clients.get(clientId ?? "");
              if (!operationId) continue;
              // Either ID links the evidence. A positive reassignment is a durable
              // contradiction for inventory to check, even when the client changed.
              if (expected?.operationId === operationId) found = true;
              if (
                !clientId ||
                status === "failed" ||
                status === "interrupted" ||
                (status === "completed") !== (completedAt !== null)
              ) {
                complete = false;
                continue;
              }
              observations.push({
                operationId,
                threadId,
                kind: "execution",
                turnId,
                itemId,
                clientUserMessageId: clientId,
                text,
                plainText,
                status,
                ...(completedAt !== null && { completedAt }),
              });
            }
            if (expected && !found) complete = false;
          }
        }
        return { complete, observations, unprovenRoutes: unprovenRoutes() };
      }),
  };
}
