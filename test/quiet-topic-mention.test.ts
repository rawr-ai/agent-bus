import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import * as Serve from "../src/serve.ts";
import { WakeObservation } from "../src/wake-observation.ts";
import { busOn, flureeStore, freshFluree, sid } from "./activity-support.ts";

test("one named topic pierce changes who can wake, not what subscribers can read", async () => {
  const store = flureeStore(await freshFluree("quiet-topic"));
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe.url;
  probe.stop(true);
  const runtime = ManagedRuntime.make(
    Serve.layerHttp({ port: Number(port), version: "test" }).pipe(Layer.provide(busOn(store)))
  );
  const client = new Client({ name: "quiet-topic-fixture", version: "1" });
  try {
    await runtime.runPromise(Effect.void);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
    );
    await client.listTools();
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });
    const ok = async (name: string, args: Record<string, unknown>) => {
      const result = await call(name, args);
      if (result.isError === true) throw new Error(`Unexpected refusal from ${name}`);
      return result.structuredContent;
    };
    const owner = (address: string) => ({ address, session: sid(address) });
    const observe = async (address: string) =>
      Schema.decodeUnknownSync(WakeObservation)(await ok("bus_observe_wake", owner(address)));

    const sender = "other/writer";
    const target = "claude/called";
    const bystander = "claude/quiet";
    const outsider = "other/nonmember";
    for (const address of [sender, target, bystander, outsider]) {
      const subscribed = address === target || address === bystander;
      await ok("bus_join", {
        ...owner(address),
        runtime: subscribed ? "claude" : "other",
        cwd: process.cwd(),
        topics: subscribed ? ["review"] : [],
      });
      if (subscribed) {
        const mutes = [{ scope: "topic", topic: "review" }];
        const activity = address === target ? "inactive" : "active";
        expect(
          await ok("bus_activity", {
            ...owner(address),
            operation: Bun.randomUUIDv7(),
            activity,
            mutes,
          })
        ).toMatchObject({ status: "APPLIED", activity, mutes });
      }
    }
    const before = await ok("bus_peers", {});
    const post = {
      from: sender,
      session: sid(sender),
      to: ["#review"],
      body: `@${target} please review`,
    };
    const decoy = Bun.randomUUIDv7();
    await ok("bus_publish", { ...post, operation: decoy });
    for (const address of [target, bystander]) expect((await observe(address)).ready).toBe(false);

    const operation = Bun.randomUUIDv7();
    const mention = { ...post, operation, pierce: [target] };
    expect(await ok("bus_publish", mention)).toMatchObject({ id: operation });
    const called = await observe(target);
    expect(called).toMatchObject({ ready: true, news: true, nextCoverage: { rung: [operation] } });
    expect((await observe(bystander)).ready).toBe(false);
    expect(await ok("bus_publish", mention)).toMatchObject({ id: operation, replayed: true });
    for (const refused of [
      { ...mention, pierce: [bystander] },
      { ...mention, operation: Bun.randomUUIDv7(), pierce: [outsider] },
    ]) {
      expect((await call("bus_publish", refused)).isError).toBe(true);
    }
    expect((await observe(target)).observationCut.head).toBe(called.observationCut.head);

    // The observer identifies eligible IDs, not delivered cues. Look those up without
    // passing a sender's receipt to the reader or acknowledging the quiet prefix.
    expect(
      await ok("bus_run_query", {
        name: "messages",
        args: { ids: called.nextCoverage?.rung },
        t: called.observationCut.head,
        ledger: called.observationCut.incarnation,
      })
    ).toMatchObject({ rows: [{ id: operation, body: post.body, to: ["#review"] }] });
    const later = Bun.randomUUIDv7();
    await ok("bus_publish", { ...post, body: "ordinary follow-up", operation: later });
    expect((await observe(target)).nextCoverage?.rung).toEqual([operation]);
    expect((await observe(bystander)).ready).toBe(false);
    expect(await ok("bus_peers", {})).toEqual(before);

    for (const address of [target, bystander]) {
      const peek = { ...owner(address), peek: true };
      expect(await ok("bus_read", { ...peek, limit: 1 })).toMatchObject({
        messages: [{ id: decoy, body: post.body, to: ["#review"] }],
      });
      expect(await ok("bus_read", peek)).toMatchObject({
        messages: [decoy, operation, later].map((id) => ({ id, to: ["#review"] })),
      });
    }
  } finally {
    try {
      await client.close();
    } finally {
      await runtime.dispose();
    }
  }
}, 30_000);
