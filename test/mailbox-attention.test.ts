import { expect, test } from "bun:test";
import { ATTENTION_BYTES } from "@agent-bus/protocol/mailbox";
import { Message } from "@agent-bus/protocol/messages";
import { Effect } from "effect";
import { admitEntry } from "../services/bus/src/service/model/policy/entry-admission.ts";
import { carrierBytes } from "../services/bus/src/service/model/policy/message-projection.ts";
import { attentionWindow } from "../services/bus/src/service/modules/mailbox/model/policy/attention.ts";

const entry = (end: number, id: string, to: string[], pierce: string[], body = "same") => ({
  end,
  message: new Message({
    id,
    from: "sender",
    ts: "2000-01-01T00:00:00Z",
    kind: "message",
    to,
    pierce,
    body,
  }),
});
const observe = (entries: ReturnType<typeof entry>[], before?: string) =>
  Effect.runPromise(attentionWindow(entries, "mine", before));

test("selects stored own routes, orders ties by id, and observes a fresh exclusive anchor", async () => {
  const entries = [
    entry(10, "z", ["#topic"], ["mine", "private-bypass"]),
    entry(10, "y", ["mine"], []),
    entry(20, "a", ["#topic"], ["mine"]),
    entry(30, "decoy", ["#topic"], ["someone-else"]),
    ...Array.from({ length: 4 }, (_, i) => entry(i, String(i), ["mine"], [])),
  ];
  const page = await observe(entries);
  expect(page.items.map(({ message, reason }) => [message.id, reason])).toEqual([
    ["a", "pierce"],
    ["z", "pierce"],
    ["y", "direct"],
    ["3", "direct"],
    ["2", "direct"],
  ]);
  expect(JSON.stringify(page)).not.toContain("private-bypass");
  expect(page.nextBefore).toBe("2");
  const changed = [...entries, entry(40, "new", ["mine"], [])];
  const rest = await observe(changed, page.nextBefore);
  expect(rest.items.map(({ message }) => message.id)).toEqual(["1", "0"]);
  expect(rest.nextBefore).toBeUndefined();
  await expect(
    observe(
      changed.filter(({ message }) => message.id !== "2"),
      "2"
    )
  ).rejects.toThrow("Start again");
  await expect(observe(changed, "decoy")).rejects.toThrow("Start again");
});

test("budgets whole duplicated carriers including their anchor and does not strand a large admitted row", async () => {
  const to = ["mine", "a".repeat(460_000)];
  const rows = [1, 2, 3].map((i) => entry(i, String(i), to, []));
  for (const { message } of rows) await Effect.runPromise(admitEntry(message));
  const first = await observe(rows);
  expect(first.items.map(({ message }) => message.id)).toEqual(["3", "2"]);
  expect(first.nextBefore).toBe("2");
  expect(carrierBytes(first)).toBeLessThanOrEqual(ATTENTION_BYTES);
  const last = await observe(rows, first.nextBefore);
  expect(last.items[0]?.message.to).toEqual(to);
  expect(last.nextBefore).toBeUndefined();

  const body = "\u0001".repeat(12_000);
  const escaped = entry(10, "escaped", ["#topic"], ["mine"], body);
  await Effect.runPromise(admitEntry(escaped.message));
  expect(Buffer.byteLength(JSON.stringify(escaped.message))).toBeGreaterThan(65_536);
  const result = await observe([escaped]);
  expect(result.items[0]?.message.body).toBe(body);

  const legacy = entry(0, "legacy", ["mine", "b".repeat(ATTENTION_BYTES)], []);
  const preceding = await observe([rows[0]!, legacy]);
  expect(preceding.nextBefore).toBe("1");
  await expect(observe([rows[0]!, legacy], preceding.nextBefore)).rejects.toThrow("legacy");
});
