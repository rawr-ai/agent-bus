import { afterAll, beforeAll, expect, test } from "bun:test";
import { Ledger } from "@agent-bus/store/contract";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { busOn, flureeStore, freshFluree, sid } from "./activity-support.ts";
import * as Serve from "./serve.ts";

const store = flureeStore(await freshFluree("quiet-attention"));
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const { port } = probe.url;
probe.stop(true);
const runtime = ManagedRuntime.make(
  Serve.layerHttp({ port: Number(port), version: "test" }).pipe(Layer.provideMerge(busOn(store)))
);
const client = new Client({ name: "quiet-attention-receiver", version: "1" });
const call = (name: string, args: Record<string, unknown>) =>
  client.callTool({ name, arguments: args });
const ok = async (name: string, args: Record<string, unknown>) => {
  const result = await call(name, args);
  if (result.isError === true) throw new Error(`Unexpected refusal from ${name}`);
  return result.structuredContent;
};
const refuses = async (name: string, args: Record<string, unknown>, reason: RegExp) =>
  expect(await call(name, args)).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringMatching(reason) }],
  });
const owner = (address: string) => ({ address, session: sid(address) });
const join = (address: string, topics: string[] = []) =>
  ok("bus_join", { ...owner(address), runtime: "other", cwd: process.cwd(), topics });
const head = () => runtime.runPromise(Effect.flatMap(Ledger, (ledger) => ledger.end));
const sender = "other/attention-author";
const post = async (to: string[], body: string, fields: Record<string, unknown> = {}) => {
  const operation = Bun.randomUUIDv7();
  await ok("bus_publish", { from: sender, session: sid(sender), to, body, operation, ...fields });
  return operation;
};

beforeAll(async () => {
  await runtime.runPromise(Effect.void);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  await client.listTools();
  await join(sender);
});
afterAll(async () => {
  try {
    await client.close();
  } finally {
    await runtime.dispose();
  }
});

test("the quiet recipient gets the exact full post behind its body-identical decoy, without reading either", async () => {
  const target = "other/quiet-target";
  const bystander = "other/quiet-bystander";
  const to = ["#reviews"];
  for (const address of [target, bystander]) {
    await join(address, ["reviews"]);
    await ok("bus_activity", {
      ...owner(address),
      operation: Bun.randomUUIDv7(),
      activity: "inactive",
      mutes: [{ scope: "topic", topic: "reviews" }],
    });
  }
  // Both indexed values fit the publish limit; the complete row cannot fit an exact-ID query page.
  const body = `@${target}: ${'{"row":"sample"}\n'.repeat(1900)}`;
  const subject = "Review ".repeat(4000);
  const decoy = await post(to, body, { subject });
  const called = await post(to, body, { subject, pierce: [target] });
  const later = await post(to, "ordinary follow-up");
  const before = await head();
  await refuses(
    "bus_run_query",
    { name: "messages", args: { ids: [called] } },
    /65536-byte result limit/
  );

  // Only the expected answer, never the receiver's input, gets the sender's ID.
  expect(await ok("bus_attention", owner(target))).toEqual({
    items: [
      {
        reason: "pierce",
        message: {
          id: called,
          ts: expect.any(String),
          kind: "message",
          from: sender,
          to,
          subject,
          body,
        },
      },
    ],
  });
  expect(await ok("bus_attention", owner(bystander))).toEqual({ items: [] });
  for (const address of [target, bystander]) {
    expect(await ok("bus_read", { ...owner(address), peek: true, limit: 1 })).toMatchObject({
      messages: [{ id: decoy, body, subject, to }],
    });
    expect(await ok("bus_read", { ...owner(address), peek: true })).toMatchObject({
      messages: [decoy, called, later].map((id) => ({ id, to })),
    });
  }
  expect(await head()).toBe(before);
}, 30_000);

test("a fresh window checks current ownership and refuses its anchor after an owner read", async () => {
  const address = "other/attention-pages";
  const mine = owner(address);
  await join(address);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push(await post([address], `private fixture item ${i}`));
  const first = await ok("bus_attention", mine);
  const { nextBefore: before } = Schema.decodeUnknownSync(
    Schema.Struct({ nextBefore: Schema.String })
  )(first);
  expect(ids[1]).toBe(before);
  const newer = await post([address], "arrived after page one");
  const item = (id: string) => ({ reason: "direct", message: { id } });
  expect(await ok("bus_attention", { ...mine, before })).toMatchObject({
    items: ids.slice(0, 1).map(item),
  });
  await refuses(
    "bus_attention",
    { ...mine, session: sid(sender), before },
    /belongs to another session/
  );

  expect(await ok("bus_read", { ...mine, limit: 2 })).toMatchObject({
    messages: ids.slice(0, 2).map((id) => ({ id })),
  });
  const afterRead = await head();
  await refuses("bus_attention", { ...mine, before }, /currently matching unread/);
  const fresh = await ok("bus_attention", mine);
  expect(fresh).toMatchObject({ items: [newer, ...ids.slice(2).reverse()].map(item) });
  expect(fresh).not.toHaveProperty("nextBefore");
  expect(await head()).toBe(afterRead);
  await ok("bus_leave", mine);
  await refuses("bus_attention", mine, /has not joined/);
}, 30_000);
