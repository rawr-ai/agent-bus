import { expect, test } from "bun:test";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Bus from "../src/Bus.ts";
import { deliverOnce, type Holds } from "../src/codex.ts";
import { LedgerError } from "../src/domain.ts";
import { layerFluree } from "../src/Fluree.ts";
import { makeRequestSummary } from "../src/fluree-request-summary.ts";
import { Ledger } from "../src/Ledger.ts";
import { fakeCodex } from "./activity-support.ts";
import { startFileFlureeServer } from "./fluree-file-server.ts";

const a = "codex/proof-a";
const b = "codex/proof-b";
const sender = "claude/proof-sender";
const session = (address: string) => `session:${address}`;
const fallbackProfile = /^fluree 4\.2\.4\s*$/.test(
  Bun.spawnSync(["fluree", "--version"]).stdout.toString()
);

const open = async () => {
  const server = await startFileFlureeServer();
  const config = server.freshLedger("native-proof");
  const transport = {
    fault: "none" as "none" | "presence_error" | "presence_large" | "command_damage",
  };
  const queries: { path: string; presence: boolean; commands: boolean }[] = [];
  const observeFetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== config.url) throw new Error("The fixture refused a non-disposable request.");
    const body = init?.body;
    const text =
      typeof body === "string"
        ? body
        : ArrayBuffer.isView(body)
          ? new TextDecoder().decode(body)
          : undefined;
    const path = decodeURIComponent(url.pathname);
    let scopedPresence = false;
    if (path.startsWith("/v1/fluree/query") && text !== undefined) {
      const { select } = JSON.parse(text) as { select?: string[] };
      const presence = select?.includes("?jt") === true && select.includes("?it");
      const commands = select?.[0] === "?c" && select[1] === "?json";
      queries.push({ path, presence, commands });
      scopedPresence = presence && path.includes("/query/");
      if (scopedPresence && path.includes("@commit:") && transport.fault === "presence_error")
        return new Response(null, { status: 503 });
      if (commands && transport.fault === "command_damage")
        return Response.json([["urn:agent-bus:command:fixture", null, null]]);
    }
    const response = await fetch(input, init);
    if (fallbackProfile && path.startsWith("/v1/fluree/info/") && response.ok) {
      const info = (await response.json()) as Record<string, unknown>;
      delete info.commitId;
      return Response.json(info);
    }
    if (scopedPresence && transport.fault === "presence_large" && response.ok) {
      const original = await response.text();
      const bytes = Buffer.byteLength(original, "utf8");
      return new Response(original + " ".repeat(32 * 1024 * 1024 + 1 - bytes));
    }
    return response;
  };
  const platform = Layer.mergeAll(
    BunFileSystem.layer,
    BunPath.layer,
    FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(
          FetchHttpClient.Fetch,
          Object.assign(observeFetch, { preconnect: fetch.preconnect })
        )
      )
    )
  );
  const time = 1_900_000_000_000;
  const requestSummary = makeRequestSummary(time, () => time);
  if (requestSummary === undefined) throw new Error("The history-count fixture failed to start.");
  const store = layerFluree(config, { requestSummary });
  const faults = { log: false, position: false, seenCommit: undefined as string | undefined };
  const controlled = Layer.effect(
    Ledger,
    Effect.map(Ledger, (base) =>
      Ledger.of({
        ...base,
        nativeCommitFor: (cut) =>
          fallbackProfile ? undefined : (faults.seenCommit ?? base.nativeCommitFor?.(cut)),
        log: (t, presenceCut) =>
          faults.log
            ? Effect.fail(new LedgerError({ message: "unavailable standing" }))
            : base.log(t, presenceCut),
        mailboxAt: (address, cut) =>
          faults.position
            ? Effect.fail(new LedgerError({ message: "unavailable position" }))
            : base.mailboxAt(address, cut),
      })
    )
  ).pipe(Layer.provideMerge(store));
  const runtime = ManagedRuntime.make(
    Bus.layer("native-proof-fixture").pipe(Layer.provideMerge(controlled), Layer.provide(platform))
  );
  const bus = <A, E>(fn: (service: Bus.Bus["Service"]) => Effect.Effect<A, E>) =>
    runtime.runPromise(Effect.flatMap(Bus.Bus, fn));
  const send = async (to: ReadonlyArray<string>, body: string, pierce?: string[]) => {
    const result = await bus((service) =>
      service.publish({
        from: sender,
        session: session(sender),
        to,
        body,
        pierce,
      })
    );
    if ("status" in result) throw new Error("The fixture publish was refused.");
    return result.message.id;
  };
  const join = (address: string, topics: string[] = []) =>
    bus((service) =>
      service.join({
        address,
        session: session(address),
        runtime: address === sender ? "claude" : "codex",
        ...(address === sender ? {} : { codexThreadId: session(address) }),
        cwd: process.cwd(),
        topics,
      })
    );
  const delivery = (address: string) =>
    Effect.flatMap(Bus.Bus, (service) =>
      service.deliverWake(address, (found) =>
        Effect.succeed({
          eligible: found.messages.map(({ id }) => id),
          unread: found.unread,
          cursor: found.cursor,
        })
      )
    );
  const read = (address: string) => bus((service) => service.take(address, session(address)));
  const run = (address: string) => runtime.runPromise(delivery(address));
  const cut = async () => {
    const {
      cut: observed,
      native,
      witnessed,
    } = await runtime.runPromise(
      Effect.gen(function* () {
        const ledger = yield* Ledger;
        const { cut } = yield* ledger.presenceAt();
        return {
          cut,
          native: yield* ledger.sourceCommitAt(cut),
          witnessed: ledger.nativeCommitFor?.(cut),
        };
      })
    );
    const response = await fetch(
      `${config.url}/v1/fluree/info/${encodeURIComponent(config.ledger)}`,
      {
        headers: { authorization: `Bearer ${config.token}` },
      }
    );
    expect(response.ok).toBe(true);
    const info = (await response.json()) as { t?: number; commitId?: string };
    const optimized = !fallbackProfile;
    if (optimized) {
      expect(info.t).toBe(observed.head);
      expect(info.commitId).toBe(native);
    }
    expect(witnessed).toBe(optimized ? native : undefined);
    return { ...observed, native, optimized };
  };
  const history = () =>
    requestSummary
      .snapshot()
      .requests.filter(({ operation }) => operation === "mailbox_history")
      .reduce((sum, { started }) => sum + started, 0);
  const stop = async () => {
    try {
      await runtime.dispose();
    } finally {
      await server.stop();
    }
  };
  return {
    server,
    bus,
    send,
    join,
    run,
    read,
    cut,
    history,
    faults,
    stop,
    runtime,
    delivery,
    queries,
    transport,
  };
};

test("native reuse never carries an empty hint or a nonempty proof into a different native history at the same height", async () => {
  const f = await open();
  try {
    const { cursor: aPosition } = await f.join(a);
    const { cursor: bPosition } = await f.join(b, ["proof"]);
    await f.join(sender);
    await f.bus((bus) =>
      bus.activity({
        address: b,
        session: session(b),
        operation: Bun.randomUUIDv7(),
        activity: "inactive",
      })
    );
    await f.server.coldCopy("before-messages");
    const old = await f.send([b], "old branch");
    await f.send(["codex/proof-unrelated"], "same-height filler");
    const original = await f.cut();
    expect(await f.run(a)).toBeUndefined();
    const before = f.history();
    expect(await f.run(b)).toEqual({ eligible: [old], unread: [old], cursor: bPosition });
    const cold = f.history() - before;
    const warmStart = f.history();
    expect(await f.run(b)).toEqual({ eligible: [old], unread: [old], cursor: bPosition });
    if (original.optimized) expect(f.history() - warmStart).toBeLessThan(cold);
    else expect(f.history() - warmStart).toBe(cold);

    await f.server.openCopy("before-messages");
    const nextA = await f.send([a], "new direct");
    const nextB = await f.send(["#proof"], "new pierce", [b]);
    const restored = await f.cut();
    expect(restored.head).toBe(original.head);
    expect(restored.incarnation).toBe(original.incarnation);
    expect(restored.native).not.toBe(original.native);
    if (original.optimized) {
      // Model a pass that observed the old tip before the provider was replaced.
      f.faults.seenCommit = original.native;
      expect((await f.runtime.runPromise(Effect.flip(f.delivery(a))))._tag).toBe("LedgerError");
      expect((await f.runtime.runPromise(Effect.flip(f.delivery(b))))._tag).toBe("LedgerError");
      f.faults.seenCommit = undefined;
    }
    expect(await f.run(a)).toEqual({ eligible: [nextA], unread: [nextA], cursor: aPosition });
    expect(await f.run(b)).toEqual({ eligible: [nextB], unread: [nextB], cursor: bPosition });
    expect(await f.cut()).toEqual(restored);

    await f.send(["codex/proof-unrelated"], "unrelated advancing head");
    const beforeAdvance = f.history();
    expect(await f.run(b)).toEqual({ eligible: [nextB], unread: [nextB], cursor: bPosition });
    expect(f.history() - beforeAdvance).toBe(cold);
    expect((await f.read(a)).map(({ id }) => id)).toEqual([nextA]);
    expect((await f.read(b)).map(({ id }) => id)).toEqual([nextB]);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native proof reuse retains routing rather than bodies and still reads eligibility and position", async () => {
  const f = await open();
  try {
    const { cursor } = await f.join(a, ["proof"]);
    await f.join(sender);
    const ambient = await f.send(["#proof"], "a".repeat(23_000));
    const direct = [await f.send([a], "b".repeat(23_000)), await f.send([a], "c".repeat(23_000))];
    const expected = { eligible: [ambient, ...direct], unread: [ambient, ...direct], cursor };
    const before = await f.cut();
    f.faults.log = true;
    const start = f.history();
    expect(await f.run(a)).toEqual({ ...expected, eligible: direct });
    const cold = f.history() - start;
    const warm = f.history();
    f.faults.log = false;
    expect(await f.run(a)).toEqual(expected);
    if (before.optimized) expect(f.history() - warm).toBeLessThan(cold);
    else expect(f.history() - warm).toBe(cold);

    f.faults.position = true;
    expect((await f.runtime.runPromise(Effect.flip(f.delivery(a))))._tag).toBe("LedgerError");
    f.faults.position = false;
    expect(await f.run(a)).toEqual(expected);
    expect(await f.cut()).toEqual(before);
    await f.send(["codex/proof-unrelated"], "advance before native delivery");
    const codex = fakeCodex();
    const holds: Holds = new Map();
    const cycle = deliverOnce(codex.openQueue, codex.daemon, holds);
    const first = f.history();
    await f.runtime.runPromise(cycle);
    expect(codex.adds()).toBe(1);
    const wakeHistory = f.history() - first;
    const second = f.history();
    await f.runtime.runPromise(cycle);
    expect(codex.adds()).toBe(1);
    if (before.optimized) expect(f.history() - second).toBeLessThan(wakeHistory);
    else expect(f.history() - second).toBe(wakeHistory);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native wake proofs share one byte budget across inboxes", async () => {
  const f = await open();
  try {
    const { cursor: aPosition } = await f.join(a);
    const { cursor: bPosition } = await f.join(b);
    await f.join(sender);
    const routes = (width: number) =>
      Array.from({ length: 260 }, (_, i) => `other/proof-${i}-${"x".repeat(width)}`);
    const moderate = routes(275);
    expect(Buffer.byteLength(JSON.stringify(moderate), "utf8")).toBeGreaterThan(64 * 1024);
    const first = await f.send([a, ...moderate], "first wide route");
    const second = await f.send([b, ...moderate], "second wide route");
    const originalCut = await f.cut();
    const aReply = { eligible: [first], unread: [first], cursor: aPosition };
    const bReply = { eligible: [second], unread: [second], cursor: bPosition };
    const count = async (address: string, reply: typeof aReply) => {
      const before = f.history();
      expect(await f.run(address)).toEqual(reply);
      return f.history() - before;
    };
    const coldA = await count(a, aReply);
    const coldB = await count(b, bReply);
    for (const [address, reply, cold] of [
      [a, aReply, coldA],
      [b, bReply, coldB],
    ] as const) {
      const warm = await count(address, reply);
      if (originalCut.optimized) expect(warm).toBeLessThan(cold);
      else expect(warm).toBe(cold);
    }
    expect(await f.cut()).toEqual(originalCut);

    // Each inbox still fits individually. Together they exceed the process-wide cap.
    const wide = routes(1_100);
    const third = await f.send([a, ...wide], "advancing first route");
    const fourth = await f.send([b, ...wide], "advancing second route");
    const nextCut = await f.cut();
    expect(nextCut.head).toBeGreaterThan(originalCut.head);
    const aExpanded = { eligible: [first, third], unread: [first, third], cursor: aPosition };
    const bExpanded = { eligible: [second, fourth], unread: [second, fourth], cursor: bPosition };
    const expandedColdA = await count(a, aExpanded);
    const expandedColdB = await count(b, bExpanded);
    const expandedWarmA = await count(a, aExpanded);
    expect(await count(b, bExpanded)).toBe(expandedColdB);
    if (nextCut.optimized) expect(expandedWarmA).toBeLessThan(expandedColdA);
    else expect(expandedWarmA).toBe(expandedColdA);
    expect(await f.cut()).toEqual(nextCut);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native delivery reuses one CID-bound presence across peers and refreshes an alternate same-height holder", async () => {
  const f = await open();
  try {
    await f.join(a, ["proof"]);
    await f.join(b, ["quiet"]);
    await f.join(sender);
    await f.bus((bus) =>
      bus.activity({
        address: b,
        session: session(b),
        operation: Bun.randomUUIDv7(),
        activity: "inactive",
      })
    );
    const prior = await f.bus((bus) =>
      Effect.map(bus.peers, (peers) => peers.find((peer) => peer.address === a))
    );
    if (prior === undefined) throw new Error("The original holder was not established.");
    const takeover = (thread: string) =>
      f.bus((bus) =>
        bus.join({
          address: a,
          runtime: "codex",
          session: thread,
          codexThreadId: thread,
          cwd: process.cwd(),
          topics: ["proof"],
          takeover: prior.joinId,
        })
      );
    await f.server.coldCopy("before-branch");
    const branch = async (thread: string) => {
      await takeover(thread);
      await f.send(["#proof"], "active ambient");
      await f.send(["#quiet"], "inactive ambient");
      return f.cut();
    };
    const before = await branch("fixture-old-thread");
    const first = fakeCodex();
    const initialHolds: Holds = new Map();
    const initialCycle = deliverOnce(first.openQueue, first.daemon, initialHolds);
    f.queries.length = 0;
    await f.runtime.runPromise(initialCycle);
    expect(first.waiting("fixture-old-thread")).toHaveLength(1);
    expect(first.waiting(session(b))).toHaveLength(0);
    const filled = f.queries.filter(({ presence }) => presence);
    if (before.optimized)
      expect(filled.map(({ path }) => path)).toEqual([
        expect.stringContaining(`@commit:${before.native}`),
      ]);
    else expect(filled.every(({ path }) => !path.includes("@commit:"))).toBe(true);
    f.queries.length = 0;
    await f.runtime.runPromise(initialCycle);
    expect(first.adds()).toBe(1);
    expect(f.queries.filter(({ commands }) => commands)).toHaveLength(2);
    if (before.optimized) expect(f.queries.filter(({ presence }) => presence)).toEqual([]);

    await f.server.openCopy("before-branch");
    const after = await branch("fixture-new-thread");
    expect(after.incarnation).toBe(before.incarnation);
    expect(after.head).toBe(before.head);
    expect(after.native).not.toBe(before.native);
    const next = fakeCodex();
    const restoredHolds: Holds = new Map();
    f.queries.length = 0;
    await f.runtime.runPromise(deliverOnce(next.openQueue, next.daemon, restoredHolds));
    expect(next.waiting("fixture-new-thread")).toHaveLength(1);
    expect(next.waiting("fixture-old-thread")).toHaveLength(0);
    expect(next.waiting(session(b))).toHaveLength(0);
    if (after.optimized)
      expect(f.queries.filter(({ presence }) => presence).map(({ path }) => path)).toEqual([
        expect.stringContaining(`@commit:${after.native}`),
      ]);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native presence fallback keeps activity's original wire bound and command refusal", async () => {
  const f = await open();
  try {
    await f.join(a, ["proof"]);
    await f.join(sender);
    await f.send(["#proof"], "ambient only");
    const cut = await f.cut();
    const cycle = async () => {
      const codex = fakeCodex();
      const holds: Holds = new Map();
      f.queries.length = 0;
      await f.runtime.runPromise(deliverOnce(codex.openQueue, codex.daemon, holds));
      return codex.adds();
    };
    f.transport.fault = "presence_error";
    expect(await cycle()).toBe(1);
    if (cut.optimized) {
      expect(f.queries.some(({ presence, path }) => presence && path.includes("@commit:"))).toBe(
        true
      );
      expect(f.queries.some(({ presence, path }) => presence && path.includes("@t:"))).toBe(true);
    }
    expect(await cycle()).toBe(1);
    expect(f.queries.some(({ presence, path }) => presence && path === "/v1/fluree/query")).toBe(
      true
    );
    f.transport.fault = "presence_large";
    expect(await cycle()).toBe(0);
    expect(f.queries.some(({ presence, path }) => presence && path.includes("@t:"))).toBe(true);
    f.transport.fault = "command_damage";
    expect(await cycle()).toBe(0);
    expect(f.queries.some(({ commands }) => commands)).toBe(true);
    expect(await f.cut()).toEqual(cut);
  } finally {
    await f.stop();
  }
}, 30_000);
