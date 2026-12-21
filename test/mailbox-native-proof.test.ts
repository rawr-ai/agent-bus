import { expect, test } from "bun:test";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Bus from "../src/Bus.ts";
import { deliverOnce, type Holds } from "../src/codex.ts";
import { LedgerError } from "../src/domain.ts";
import { layerFluree } from "../src/Fluree.ts";
import { makeRequestSummary } from "../src/fluree-request-summary.ts";
import { Ledger, NativePresenceRead } from "../src/Ledger.ts";
import { fakeCodex } from "./activity-support.ts";
import { startFileFlureeServer } from "./fluree-file-server.ts";

const a = "codex/proof-a";
const b = "codex/proof-b";
const sender = "claude/proof-sender";
const session = (address: string) => `session:${address}`;

const open = async ({
  changes,
  ...options
}: {
  readonly changes?: Stream.Stream<void>;
  readonly reuseUnchangedNativeActivity?: boolean;
  readonly unfilteredHistory?: boolean;
} = {}) => {
  const server = await startFileFlureeServer(undefined, options.unfilteredHistory ? 1 : undefined);
  const config = server.freshLedger("native-proof");
  const transport = {
    omitCommitId: false,
    omitIndexId: false,
    fault: "none" as
      | "none"
      | "presence_error"
      | "presence_large"
      | "command_damage"
      | "command_future"
      | "command_error"
      | "mailbox_error",
    presenceBytes: undefined as number | undefined,
    commandBytes: undefined as number | undefined,
    inspect: undefined as ((url: URL) => Response | undefined) | undefined,
  };
  const queries: {
    path: string;
    presence: boolean;
    commands: boolean;
    direct: boolean;
    receipt: boolean;
    receiptType: boolean;
  }[] = [];
  const observeFetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== config.url) throw new Error("The fixture refused a non-disposable request.");
    const override = transport.inspect?.(url);
    if (override !== undefined) return override;
    const body = init?.body;
    const text =
      typeof body === "string"
        ? body
        : ArrayBuffer.isView(body)
          ? new TextDecoder().decode(body)
          : undefined;
    const path = decodeURIComponent(url.pathname);
    let scopedPresence = false;
    let commands = false;
    if (path.startsWith("/v1/fluree/query") && text !== undefined) {
      const { select, selectDistinct } = JSON.parse(text) as {
        select?: string | string[];
        selectDistinct?: string[];
      };
      const presence = select?.includes("?jt") === true && select.includes("?it");
      commands = select?.[0] === "?c" && select[1] === "?json";
      const direct = selectDistinct?.join(" ") === "?t ?id ?json";
      const receiptType = Array.isArray(select) && select.join(" ") === "?type ?t ?asserted";
      const receipt =
        Array.isArray(select) && select.includes("?typeT") && select.includes("?predicate");
      queries.push({ path, presence, commands, direct, receipt, receiptType });
      scopedPresence = presence && path.includes("/query/");
      if (scopedPresence && path.includes("@commit:") && transport.fault === "presence_error")
        return new Response(null, { status: 503 });
      if (commands && transport.fault === "command_damage")
        return Response.json([["urn:agent-bus:command:fixture", null, null]]);
      if (commands && path.includes("@commit:") && transport.fault === "command_error")
        return new Response(null, { status: 503 });
      if (
        Array.isArray(select) &&
        select.includes("?isType") &&
        select.includes("?json") &&
        transport.fault === "mailbox_error"
      )
        return new Response(null, { status: 503 });
    }
    const response = await server.fetch(input, init);
    if (commands && transport.fault === "command_future" && response.ok) {
      const rows = (await response.json()) as Array<[string, string, number]>;
      return Response.json(rows.map(([subject, json]) => [subject, json, Number.MAX_SAFE_INTEGER]));
    }
    if (
      (transport.omitCommitId || transport.omitIndexId) &&
      path.startsWith("/v1/fluree/info/") &&
      response.ok
    ) {
      const info = (await response.json()) as Record<string, unknown>;
      if (transport.omitCommitId) delete info.commitId;
      if (transport.omitIndexId) delete info.indexId;
      return Response.json(info);
    }
    const bytes = scopedPresence
      ? transport.fault === "presence_large"
        ? 32 * 1024 * 1024 + 1
        : transport.presenceBytes
      : commands
        ? transport.commandBytes
        : undefined;
    if (bytes !== undefined && response.ok) {
      const original = new Uint8Array(await response.arrayBuffer());
      const padding = new Uint8Array(64 * 1024).fill(32);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(original);
            for (
              let remaining = bytes - original.length;
              remaining > 0;
              remaining -= padding.length
            )
              controller.enqueue(padding.subarray(0, Math.min(remaining, padding.length)));
            controller.close();
          },
        })
      );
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
          Object.assign(observeFetch, { preconnect: server.fetch.preconnect })
        )
      )
    )
  );
  const time = 1_900_000_000_000;
  const requestSummary = makeRequestSummary(time, () => time);
  if (requestSummary === undefined) throw new Error("The history-count fixture failed to start.");
  const store = layerFluree(config, { requestSummary, ...options });
  const faults = {
    log: false,
    position: false,
    seenCommit: undefined as string | undefined,
    closingIncarnation: false,
    confirming: false,
  };
  const controlled = Layer.effect(
    Ledger,
    Effect.map(Ledger, (base) =>
      Ledger.of({
        ...base,
        changes: changes ?? base.changes,
        nativeCommitFor: (cut) => faults.seenCommit ?? base.nativeCommitFor?.(cut),
        sourceCommitAt: (cut) =>
          Effect.suspend(() => {
            if (!faults.closingIncarnation) return base.sourceCommitAt(cut);
            faults.confirming = true;
            return base.sourceCommitAt(cut).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  faults.confirming = false;
                })
              )
            );
          }),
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
  const info = async () => {
    const response = await server.fetch(
      `${config.url}/v1/fluree/info/${encodeURIComponent(config.ledger)}`,
      { headers: { authorization: `Bearer ${config.token}` } }
    );
    expect(response.ok).toBe(true);
    return (await response.json()) as {
      readonly t: number;
      readonly commitId: string;
      readonly indexId?: string;
      readonly ledger: { readonly "index-t": number };
    };
  };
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
    // Check the unmodified server separately from the evidence supplied to the reader.
    const tip = await info();
    expect(tip.t).toBe(observed.head);
    expect(tip.commitId).toBe(native);
    expect(witnessed).toBe(transport.omitCommitId ? undefined : native);
    return { ...observed, native };
  };
  const indexedCut = async () => {
    let tip = await info();
    const head = tip.t;
    for (let n = 0; n < 100 && tip.ledger["index-t"] !== head; n++) {
      await Bun.sleep(50);
      tip = await info();
    }
    expect(tip.ledger["index-t"]).toBe(head);
    expect(tip.indexId).toMatch(/^b[a-z2-7]+$/);
    const observed = await cut();
    expect(observed.head).toBe(head);
    expect(observed.native).toBe(tip.commitId);
    return observed;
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
    indexedCut,
    history,
    faults,
    stop,
    runtime,
    delivery,
    queries,
    transport,
  };
};

test("a pending wait refuses the next read after a failed provider restart", async () => {
  // Drive just the wake signal. The qualifier covers delivery after a successful restart.
  const subscribed = Deferred.makeUnsafe<void>();
  const retry = Deferred.makeUnsafe<void>();
  const f = await open({
    changes: Stream.fromEffect(
      Deferred.succeed(subscribed, undefined).pipe(Effect.andThen(Deferred.await(retry)))
    ),
  });
  try {
    await f.join(a);
    await f.bus((bus) =>
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(bus.wait({ address: a, session: session(a) }));
        // Subscription follows the first complete, empty read.
        yield* Deferred.await(subscribed).pipe(Effect.timeout("5 seconds"));
        yield* Effect.promise(async () => {
          await expect(f.server.restart("/usr/bin/false")).rejects.toThrow("supervisor exited");
        });
        let received = 0;
        const other = Bun.serve({
          hostname: "127.0.0.1",
          port: Number(new URL(f.server.url).port),
          fetch() {
            received++;
            return new Response();
          },
        });
        try {
          let attempts = 0;
          f.transport.inspect = () => {
            attempts++;
            return undefined;
          };
          yield* Deferred.succeed(retry, undefined);
          const failure = yield* Fiber.join(pending).pipe(Effect.flip, Effect.timeout("5 seconds"));
          expect(failure._tag).toBe("LedgerError");
          expect(attempts).toBeGreaterThan(0);
          expect(received).toBe(0);
        } finally {
          other.stop(true);
        }
      })
    );
  } finally {
    await f.stop();
  }
}, 30_000);

test("indexed empty and nonempty proofs are replaced after a same-height restore", async () => {
  const f = await open({ unfilteredHistory: true });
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
    const original = await f.indexedCut();
    const emptyStart = f.history();
    expect(await f.run(a)).toBeUndefined();
    expect(f.history() - emptyStart).toBeGreaterThan(0);
    const emptyWarm = f.history();
    expect(await f.run(a)).toBeUndefined();
    expect(f.history() - emptyWarm).toBe(0);
    const before = f.history();
    expect(await f.run(b)).toEqual({ eligible: [old], unread: [old], cursor: bPosition });
    expect(f.history() - before).toBeGreaterThan(0);
    const warmStart = f.history();
    expect(await f.run(b)).toEqual({ eligible: [old], unread: [old], cursor: bPosition });
    expect(f.history() - warmStart).toBe(0);

    await f.server.openCopy("before-messages");
    const nextA = await f.send([a], "new direct");
    const nextB = await f.send(["#proof"], "new pierce", [b]);
    const restored = await f.indexedCut();
    expect(restored.head).toBe(original.head);
    expect(restored.incarnation).toBe(original.incarnation);
    expect(restored.native).not.toBe(original.native);
    // Model a pass that observed the old tip before the provider was replaced.
    f.faults.seenCommit = original.native;
    expect((await f.runtime.runPromise(Effect.flip(f.delivery(a))))._tag).toBe("LedgerError");
    expect((await f.runtime.runPromise(Effect.flip(f.delivery(b))))._tag).toBe("LedgerError");
    f.faults.seenCommit = undefined;
    expect(await f.run(a)).toEqual({ eligible: [nextA], unread: [nextA], cursor: aPosition });
    expect(await f.run(b)).toEqual({ eligible: [nextB], unread: [nextB], cursor: bPosition });
    expect(await f.cut()).toEqual(restored);

    await f.send(["codex/proof-unrelated"], "unrelated advancing head");
    const beforeAdvance = f.history();
    expect(await f.run(b)).toEqual({ eligible: [nextB], unread: [nextB], cursor: bPosition });
    expect(f.history() - beforeAdvance).toBeGreaterThan(0);
    expect((await f.read(a)).map(({ id }) => id)).toEqual([nextA]);
    expect((await f.read(b)).map(({ id }) => id)).toEqual([nextB]);
  } finally {
    await f.stop();
  }
}, 30_000);

test("a missing commitId after a restore forces fresh reads at the same transaction", async () => {
  const f = await open({ reuseUnchangedNativeActivity: true, unfilteredHistory: true });
  try {
    const { cursor: emptyCursor } = await f.join(a);
    const { cursor } = await f.join(b, ["proof"]);
    await f.join(sender);
    await f.server.coldCopy("before-mail");
    const mail = async (body: string, target: string) => {
      const id = await f.send(["#proof"], body);
      const direct = await f.send([target], "direct");
      return {
        expected: { eligible: [id], unread: [id], cursor },
        direct,
        cut: await f.indexedCut(),
      };
    };
    const visit = f.delivery(b).pipe(Effect.provideService(NativePresenceRead, true));
    const original = await mail("old", "codex/proof-unrelated");
    expect(await f.run(a)).toBeUndefined();
    const start = f.history();
    expect(await f.runtime.runPromise(visit)).toEqual(original.expected);
    expect(f.history() - start).toBeGreaterThan(0);
    const warm = f.history();
    f.queries.length = 0;
    expect(await f.runtime.runPromise(visit)).toEqual(original.expected);
    expect(f.history() - warm).toBe(0);
    expect(f.queries.some((q) => q.presence || q.commands)).toBe(false);

    await f.server.openCopy("before-mail");
    f.transport.omitCommitId = true;
    const restored = await mail("new", a);
    expect(restored.cut.incarnation).toBe(original.cut.incarnation);
    expect(restored.cut.head).toBe(original.cut.head);
    expect(restored.cut.native).not.toBe(original.cut.native);
    expect(await f.run(a)).toEqual({
      eligible: [restored.direct],
      unread: [restored.direct],
      cursor: emptyCursor,
    });
    const current = expect.stringContaining(`@t:${restored.cut.head}`);
    for (let pass = 0; pass < 2; pass++) {
      f.queries.length = 0;
      const before = f.history();
      expect(await f.runtime.runPromise(visit)).toEqual(restored.expected);
      expect(f.history() - before).toBeGreaterThan(0);
      expect(f.queries.some((q) => q.path.includes("@commit:"))).toBe(false);
      expect(f.queries.filter((q) => q.presence).map((q) => q.path)).toEqual(
        expect.arrayContaining([current])
      );
      expect(f.queries.filter((q) => q.commands).map((q) => q.path)).toEqual(
        expect.arrayContaining([current])
      );
    }
    f.faults.position = true;
    expect((await f.runtime.runPromise(Effect.flip(visit)))._tag).toBe("LedgerError");
    f.faults.position = false;
    expect(await f.runtime.runPromise(visit)).toEqual(restored.expected);
  } finally {
    await f.stop();
  }
}, 30_000);

test("an indexed routing proof still reads current eligibility and position", async () => {
  const f = await open({ unfilteredHistory: true });
  try {
    const { cursor } = await f.join(a, ["proof"]);
    await f.join(sender);
    const ambient = await f.send(["#proof"], "a".repeat(23_000));
    const direct = [await f.send([a], "b".repeat(23_000)), await f.send([a], "c".repeat(23_000))];
    const expected = { eligible: [ambient, ...direct], unread: [ambient, ...direct], cursor };
    const before = await f.indexedCut();
    f.faults.log = true;
    const start = f.history();
    expect(await f.run(a)).toEqual({ ...expected, eligible: direct });
    expect(f.history() - start).toBeGreaterThan(0);
    const warm = f.history();
    f.faults.log = false;
    expect(await f.run(a)).toEqual(expected);
    expect(f.history() - warm).toBe(0);

    f.faults.position = true;
    expect((await f.runtime.runPromise(Effect.flip(f.delivery(a))))._tag).toBe("LedgerError");
    f.faults.position = false;
    expect(await f.run(a)).toEqual(expected);
    expect(await f.cut()).toEqual(before);
    await f.send(["codex/proof-unrelated"], "advance before native delivery");
    await f.indexedCut();
    const codex = fakeCodex();
    const holds: Holds = new Map();
    const cycle = deliverOnce(codex.openQueue, codex.daemon, holds);
    const first = f.history();
    await f.runtime.runPromise(cycle);
    expect(codex.adds()).toBe(1);
    expect(f.history() - first).toBeGreaterThan(0);
    const second = f.history();
    await f.runtime.runPromise(cycle);
    expect(codex.adds()).toBe(1);
    expect(f.history() - second).toBe(0);
  } finally {
    await f.stop();
  }
}, 30_000);

test("an unknown index forces a fresh wake scan and a failed scan discards the old proof", async () => {
  const f = await open({ unfilteredHistory: true });
  try {
    const { cursor } = await f.join(a);
    await f.join(sender);
    const id = await f.send([a], "direct");
    const at = await f.indexedCut();
    const expected = { eligible: [id], unread: [id], cursor };
    expect(await f.run(a)).toEqual(expected);
    const codex = fakeCodex();
    const holds: Holds = new Map();
    const cycle = deliverOnce(codex.openQueue, codex.daemon, holds);
    const warm = f.history();
    await f.runtime.runPromise(cycle);
    expect(f.history() - warm).toBe(0);
    expect(codex.adds()).toBe(1);

    f.transport.omitIndexId = true;
    f.transport.fault = "mailbox_error";
    const failed = f.history();
    expect((await f.runtime.runPromise(Effect.flip(f.delivery(a))))._tag).toBe("LedgerError");
    expect(f.history() - failed).toBeGreaterThan(0);

    f.transport.fault = "none";
    f.transport.omitIndexId = false;
    const recovered = f.history();
    expect(await f.run(a)).toEqual(expected);
    expect(f.history() - recovered).toBeGreaterThan(0);

    f.transport.omitIndexId = true;
    for (let pass = 0; pass < 2; pass++) {
      const start = f.history();
      await f.runtime.runPromise(cycle);
      expect(f.history() - start).toBeGreaterThan(0);
      expect(codex.adds()).toBe(1);
      expect(codex.waiting(session(a))).toHaveLength(1);
    }
    expect(await f.cut()).toEqual(at);
  } finally {
    await f.stop();
  }
}, 30_000);

test("filtered empty reads and wakes rescan history at the same cut", async () => {
  const f = await open();
  try {
    await f.join(a);
    await f.join(sender);
    await f.send([b], "unrelated");
    const at = await f.cut();
    for (let pass = 0; pass < 2; pass++) {
      const beforeRead = f.history();
      expect(await f.read(a)).toEqual([]);
      expect(f.history() - beforeRead).toBeGreaterThan(0);
      const beforeWake = f.history();
      expect(await f.run(a)).toBeUndefined();
      expect(f.history() - beforeWake).toBeGreaterThan(0);
    }
    expect(await f.cut()).toEqual(at);
  } finally {
    await f.stop();
  }
}, 30_000);

test("each warm Codex visit confirms authority before posting and removing a nudge", async () => {
  const f = await open({ unfilteredHistory: true });
  try {
    const { cursor } = await f.join(a);
    await f.join(sender);
    const sent = await f.send([a], "direct");
    const codex = fakeCodex();
    const holds: Holds = new Map();
    const cycle = deliverOnce(codex.openQueue, codex.daemon, holds);
    const prime = () =>
      f.runtime.runPromise(f.delivery(a).pipe(Effect.provideService(NativePresenceRead, true)));
    const check = async (refuse: boolean) => {
      const before = await f.indexedCut();
      let resolvedTip = false;
      let replaced = false;
      const previous = structuredClone(holds);
      const opened = codex.state.opened;
      f.faults.closingIncarnation = refuse;
      f.transport.inspect = (url) => {
        if (!f.faults.confirming || !url.pathname.includes("/show/")) return undefined;
        const at = url.searchParams.get("commit") ?? "";
        if (at === `t:${before.head}`) resolvedTip = true;
        // The commit is correct. The provider changes before confirmation finishes.
        if (resolvedTip && at === "t:1") {
          replaced = true;
          return Response.json({ id: "changed" });
        }
        return undefined;
      };
      try {
        await f.runtime.runPromise(cycle);
      } finally {
        f.transport.inspect = undefined;
        f.faults.closingIncarnation = false;
      }
      expect(replaced).toBe(refuse);
      if (refuse) {
        expect(codex.state.opened).toBe(opened);
        expect(holds).toEqual(previous);
      }
      expect(await f.cut()).toEqual(before);
    };
    await f.indexedCut();
    expect(await prime()).toEqual({ eligible: [sent], unread: [sent], cursor });
    await check(true);
    expect(codex.adds()).toBe(0);
    await check(false);
    expect(codex.waiting(session(a))).toHaveLength(1);
    expect((await f.read(a)).map(({ id }) => id)).toEqual([sent]);
    await f.indexedCut();
    expect(await prime()).toBeUndefined();
    await check(true);
    expect(codex.waiting(session(a))).toHaveLength(1);
    await check(false);
    expect(codex.waiting(session(a))).toEqual([]);
    expect(codex.adds()).toBe(1);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native wake proofs share one byte budget across inboxes", async () => {
  const f = await open({ unfilteredHistory: true });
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
    const originalCut = await f.indexedCut();
    const aReply = { eligible: [first], unread: [first], cursor: aPosition };
    const bReply = { eligible: [second], unread: [second], cursor: bPosition };
    const count = async (address: string, reply: typeof aReply) => {
      const before = f.history();
      expect(await f.run(address)).toEqual(reply);
      return f.history() - before;
    };
    expect(await count(a, aReply)).toBeGreaterThan(0);
    expect(await count(b, bReply)).toBeGreaterThan(0);
    expect(await count(a, aReply)).toBe(0);
    expect(await count(b, bReply)).toBe(0);
    expect(await f.cut()).toEqual(originalCut);

    // Each inbox still fits individually. Together they exceed the process-wide cap.
    const wide = routes(1_100);
    const third = await f.send([a, ...wide], "advancing first route");
    const fourth = await f.send([b, ...wide], "advancing second route");
    const nextCut = await f.indexedCut();
    expect(nextCut.head).toBeGreaterThan(originalCut.head);
    const aExpanded = { eligible: [first, third], unread: [first, third], cursor: aPosition };
    const bExpanded = { eligible: [second, fourth], unread: [second, fourth], cursor: bPosition };
    expect(await count(a, aExpanded)).toBeGreaterThan(0);
    expect(await count(a, aExpanded)).toBe(0);
    expect(await count(b, bExpanded)).toBeGreaterThan(0);
    expect(await count(b, bExpanded)).toBe(0);
    expect(await count(a, aExpanded)).toBeGreaterThan(0);
    expect(await count(a, aExpanded)).toBe(0);
    expect(await f.cut()).toEqual(nextCut);
  } finally {
    await f.stop();
  }
}, 30_000);

test("Claude shares verified discovery only and still checks ownership for every wake", async () => {
  const f = await open();
  try {
    await f.join(sender);
    await f.join(a);
    const post = () =>
      f.bus((bus) => bus.publish({ from: a, session: session(a), to: [sender], body: "direct" }));
    await post();
    const wake = () => f.bus((bus) => bus.wake(session(sender), 3, true));
    f.queries.length = 0;
    expect((await wake()).addresses).toEqual([sender]);
    expect((await wake()).addresses).toEqual([sender]);
    const presence = f.queries.filter((q) => q.presence);
    expect(presence.filter((q) => q.path.includes("@commit:"))).toHaveLength(1);
    expect(presence.filter((q) => !q.path.includes("@commit:"))).toHaveLength(2);
    await post();
    expect((await wake()).addresses).toEqual([sender]);
    expect(f.queries.filter((q) => q.presence && q.path.includes("@commit:"))).toHaveLength(2);
    expect(await f.read(sender)).toHaveLength(2);
  } finally {
    await f.stop();
  }
});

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
    expect(filled.map(({ path }) => path)).toEqual([
      expect.stringContaining(`@commit:${before.native}`),
    ]);
    f.queries.length = 0;
    const warm = f.history();
    await f.runtime.runPromise(initialCycle);
    expect(first.adds()).toBe(1);
    expect(f.history() - warm).toBeGreaterThan(0);
    expect(f.queries.filter(({ commands }) => commands)).toHaveLength(0);
    expect(f.queries.filter(({ presence }) => presence)).toEqual([]);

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
    expect(f.queries.some(({ presence, path }) => presence && path.includes("@commit:"))).toBe(
      true
    );
    expect(f.queries.some(({ presence, path }) => presence && path.includes("@t:"))).toBe(true);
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
    f.transport.fault = "command_error";
    expect(await cycle()).toBe(0);
    expect(f.queries.filter(({ commands }) => commands).map(({ path }) => path)).toEqual([
      expect.stringContaining(`@commit:${cut.native}`),
    ]);
    f.transport.fault = "none";
    expect(await cycle()).toBe(1);
    expect(f.queries.filter(({ commands }) => commands)).toHaveLength(1);
    expect(await cycle()).toBe(1);
    expect(f.queries.filter(({ commands }) => commands)).toHaveLength(0);
    expect(await f.cut()).toEqual(cut);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native wake refreshes activity after a same-height restore that changes only commands", async () => {
  const f = await open();
  try {
    await f.join(a, ["proof"]);
    await f.join(b, ["proof"]);
    await f.join(sender);
    const mail = await f.send(["#proof"], "fixed ambient mail");
    await f.server.coldCopy("before-commands");
    const branch = async (active: string) => {
      for (const address of [a, b]) {
        await f.bus((bus) =>
          bus.activity({
            address,
            session: session(address),
            operation: Bun.randomUUIDv7(),
            activity: address === active ? "active" : "inactive",
          })
        );
      }
      return f.cut();
    };
    const verify = async (cut: Awaited<ReturnType<typeof branch>>, active: string) => {
      const codex = fakeCodex();
      const holds: Holds = new Map();
      const cycle = deliverOnce(codex.openQueue, codex.daemon, holds);
      // A future command cannot activate a holder or enter the same-commit cache.
      f.transport.fault = "command_future";
      f.queries.length = 0;
      await f.runtime.runPromise(cycle);
      expect(f.queries.some(({ commands }) => commands)).toBe(true);
      expect(codex.adds()).toBe(0);
      f.transport.fault = "none";
      f.queries.length = 0;
      await f.runtime.runPromise(cycle);
      expect(codex.waiting(session(active))).toHaveLength(1);
      expect(codex.waiting(session(active === a ? b : a))).toHaveLength(0);
      const commands = f.queries.filter(({ commands }) => commands);
      expect(commands.map(({ path }) => path)).toEqual([
        expect.stringContaining(`@commit:${cut.native}`),
      ]);
      f.queries.length = 0;
      await f.runtime.runPromise(cycle);
      expect(codex.adds()).toBe(1);
      expect(f.queries.filter(({ commands }) => commands)).toHaveLength(0);
      expect(await f.cut()).toEqual(cut);
    };
    const before = await branch(b);
    await verify(before, b);
    await f.server.openCopy("before-commands");
    const after = await branch(a);
    expect(after.head).toBe(before.head);
    expect(after.incarnation).toBe(before.incarnation);
    expect(after.native).not.toBe(before.native);
    await verify(after, a);
    expect((await f.read(a)).map(({ id }) => id)).toEqual([mail]);
    expect((await f.read(b)).map(({ id }) => id)).toEqual([mail]);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native activity shares one retained wire budget and keeps the full command read allowance", async () => {
  const f = await open();
  try {
    await f.join(a, ["proof"]);
    await f.join(sender);
    await f.send(["#proof"], "ambient mail within the cursor");
    const cut = await f.cut();
    const cycle = async () => {
      const codex = fakeCodex();
      f.queries.length = 0;
      await f.runtime.runPromise(deliverOnce(codex.openQueue, codex.daemon, new Map()));
      return { adds: codex.adds(), commands: f.queries.filter(({ commands }) => commands).length };
    };
    f.transport.presenceBytes = 16 * 1024 * 1024;
    f.transport.commandBytes = 16 * 1024 * 1024 + 1;
    expect(await cycle()).toEqual({ adds: 1, commands: 1 });
    expect(await cycle()).toEqual({ adds: 1, commands: 1 });
    f.transport.commandBytes = 32 * 1024 * 1024 + 1;
    expect(await cycle()).toEqual({ adds: 0, commands: 1 });
    f.transport.commandBytes = undefined;
    expect(await cycle()).toEqual({ adds: 1, commands: 1 });
    expect(await cycle()).toEqual({ adds: 1, commands: 0 });
    expect(await f.cut()).toEqual(cut);
  } finally {
    await f.stop();
  }
}, 30_000);

test("native wake reuses activity after sends and an acknowledgement, then refreshes it after a command", async () => {
  const f = await open({ reuseUnchangedNativeActivity: true });
  try {
    const { cursor } = await f.join(a, ["proof"]);
    await f.join(sender);
    const inactivate = async () => {
      const result = await f.bus((bus) =>
        bus.activity({
          address: a,
          session: session(a),
          operation: Bun.randomUUIDv7(),
          activity: "inactive",
        })
      );
      expect(result.status).toBe("APPLIED");
    };
    const wake = async (
      at: Awaited<ReturnType<typeof f.cut>>,
      fresh: boolean,
      expected: { eligible: string[]; unread: string[]; cursor: number } | undefined
    ) => {
      f.queries.length = 0;
      const effect = f.delivery(a).pipe(Effect.provideService(NativePresenceRead, true));
      expect(await f.runtime.runPromise(effect)).toEqual(expected);
      const presence = f.queries.filter((query) => query.presence).map(({ path }) => path);
      const commands = f.queries.filter((query) => query.commands).map(({ path }) => path);
      const direct = f.queries.filter((query) => query.direct).map(({ path }) => path);
      const reads = fresh ? [expect.stringContaining(`@commit:${at.native}`)] : [];
      expect(presence).toEqual(reads);
      expect(commands).toEqual(reads);
      expect(direct).toEqual([expect.stringContaining(`@t:${at.head}`)]);
    };

    await inactivate();
    const first = await f.send(["#proof"], "first unread ambient");
    const firstCut = await f.cut();
    const second = await f.send(["#proof"], "second unread ambient");
    const before = await f.cut();
    await wake(before, true, undefined);

    await f.send([b], "direct to another address");
    const unrelated = await f.cut();
    expect(unrelated.head).toBe(before.head + 1);
    await wake(unrelated, false, undefined);

    const direct = await f.send([a], "direct to the subscriber");
    const reactivated = await f.cut();
    expect(reactivated.head).toBe(unrelated.head + 1);
    const all = [first, second, direct];
    await wake(reactivated, false, { eligible: all, unread: all, cursor });

    const read = await f.bus((bus) => bus.read({ address: a, session: session(a), limit: 1 }));
    expect(read.messages.map(({ id }) => id)).toEqual([first]);
    expect(read.receipt?.through).toBe(firstCut.head);
    const acknowledged = await f.cut();
    expect(acknowledged.head).toBe(reactivated.head + 1);
    const unread = [second, direct];
    await wake(acknowledged, false, { eligible: unread, unread, cursor: firstCut.head });

    await inactivate();
    const inactive = await f.cut();
    expect(inactive.head).toBe(acknowledged.head + 1);
    await wake(inactive, true, { eligible: [direct], unread, cursor: firstCut.head });
  } finally {
    await f.stop();
  }
}, 30_000);

const checkClaudeHolder = async (unfilteredHistory: boolean) => {
  const f = await open({ reuseUnchangedNativeActivity: true, unfilteredHistory });
  try {
    await f.join(a, ["proof"]);
    await f.join(sender);
    const prior = await f.bus((bus) =>
      Effect.map(bus.peers, (peers) => peers.find((peer) => peer.address === sender))
    );
    if (prior === undefined) throw new Error("The Claude holder was not established.");
    await f.send(["#proof"], "ambient");
    const at = await (unfilteredHistory ? f.indexedCut() : f.cut());
    f.queries.length = 0;
    await f.runtime.runPromise(f.delivery(a).pipe(Effect.provideService(NativePresenceRead, true)));
    expect(f.queries.some((q) => q.commands)).toBe(true);
    await f.bus((bus) =>
      bus.publish({ from: a, session: session(a), to: [sender], body: "direct" })
    );
    const next = await (unfilteredHistory ? f.indexedCut() : f.cut());
    expect(next.head).toBe(at.head + 1);
    const wake = () => f.bus((bus) => bus.wake(session(sender), 3, true));
    for (let pass = 0; pass < 2; pass++) {
      f.queries.length = 0;
      const history = f.history();
      expect((await wake()).addresses).toEqual([sender]);
      const reads = f.queries.filter((q) => q.presence);
      expect(reads.some((q) => q.path.includes("@commit:"))).toBe(false);
      expect(reads).toHaveLength(unfilteredHistory ? 0 : 1);
      if (unfilteredHistory) {
        // A routing hit still validates the receipt under the address lock, at this pass's cut.
        expect(f.queries.filter((q) => q.receipt).map((q) => q.path)).toEqual([
          expect.stringMatching(new RegExp(`@t:${next.head}$`)),
        ]);
        expect(f.queries.some((q) => q.receiptType)).toBe(false);
        if (pass === 0) expect(f.history() - history).toBeGreaterThan(0);
        else expect(f.history() - history).toBe(0);
      } else expect(f.history() - history).toBeGreaterThan(0);
    }
    if (unfilteredHistory) {
      f.transport.omitCommitId = true;
      f.queries.length = 0;
      const history = f.history();
      expect((await wake()).addresses).toEqual([sender]);
      expect(f.queries.filter((q) => q.presence)).toHaveLength(2);
      expect(f.queries.some((q) => q.path.includes("@commit:"))).toBe(false);
      expect(f.queries.filter((q) => q.receipt).map((q) => q.path)).toEqual([
        expect.stringContaining(`@t:${next.head}`),
      ]);
      expect(f.history() - history).toBeGreaterThan(0);
    }
    await f.bus((bus) =>
      bus.join({
        address: sender,
        session: "replacement",
        runtime: "claude",
        cwd: process.cwd(),
        takeover: prior.joinId,
        topics: [],
      })
    );
    expect((await wake()).addresses).toEqual([]);
    if (unfilteredHistory) {
      f.transport.omitCommitId = false;
      expect((await wake()).addresses).toEqual([]);
    }
  } finally {
    await f.stop();
  }
};

test(
  "Claude discovery can reuse an unchanged pair and still checks the current holder",
  () => checkClaudeHolder(false),
  30_000
);
test(
  "guarded Claude waits reuse verified presence and routing but reject a takeover",
  () => checkClaudeHolder(true),
  30_000
);
