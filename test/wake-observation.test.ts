import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerFluree } from "@agent-bus/app/ledger";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Message, Presence } from "@agent-bus/protocol/messages";
import {
  MAX_WAKE_COVERAGE_IDS,
  MAX_WAKE_OBSERVATION_BYTES,
  type ObserveWakeRequest,
  WakeBindingCheck,
  WakeObservation,
} from "@agent-bus/protocol/wake";
import { QueryGateway } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Option, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import type { ActivityInput } from "../services/bus/src/service/modules/messaging/model/policy/index.ts";
import { Ledger } from "../src/Ledger.ts";
import { peerTools } from "../src/private-web/peer.ts";
import { BusFixture, type JoinInput, layerBus } from "./bus-fixture.ts";
import { freshLedger } from "./fluree-server.ts";
import { layerJsonl } from "./jsonl-ledger.ts";
import { takeMail } from "./mailbox-reader.ts";
import * as Serve from "./serve.ts";

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
const address = "fixture/observer";
const session = "fixture-owner";
const sender = "fixture/sender";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const open = async (kind = "jsonl", silent = false, ownerRuntime: "claude" | "other" = "other") => {
  const dir = mkdtempSync(join(tmpdir(), "agent-bus-observe-"));
  const store = ManagedRuntime.make(
    kind === "fluree"
      ? layerFluree(await freshLedger("wake-observation")).pipe(Layer.provide(platform))
      : layerJsonl(join(dir, "ledger.jsonl")).pipe(Layer.provide(platform))
  );
  cleanups.push(async () => {
    await store.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = await store.runPromise(Ledger);
  const gateway = await store.runPromise(QueryGateway);
  const state: {
    /** Mailbox starts and acknowledgements. */
    mailboxWrites: number;
    /** Mailbox position reads. */
    mailboxReads: number;
    ledgerWrites: number;
    /** Pinned entry reads (`readAt`), the slice a mailbox read and an observation use. */
    reads: number;
    /** How often each one-shot seam below actually ran. */
    fired: { before: number; after: number; fail: number; candidates: number };
    beforeRead?: () => Effect.Effect<void>;
    afterRead?: () => Effect.Effect<void>;
    failRead?: boolean;
    /** Runs inside the candidate enumeration that runs concurrently with `readAt`. */
    holdCandidates?: () => Effect.Effect<void>;
    failLog?: boolean;
    replacement?: string;
    failPresence?: boolean;
    afterPresence?: () => Effect.Effect<void>;
  } = {
    mailboxWrites: 0,
    mailboxReads: 0,
    ledgerWrites: 0,
    reads: 0,
    fired: { before: 0, after: 0, fail: 0, candidates: 0 },
  };
  const mailboxWrite = <A, E>(write: Effect.Effect<A, E>) =>
    Effect.suspend(() => {
      state.ledgerWrites++;
      state.mailboxWrites++;
      return write;
    });
  const ledger = Ledger.of({
    ...base,
    append: (message) =>
      Effect.suspend(() => {
        state.ledgerWrites++;
        return base.append(message);
      }),
    admit: (message, cut) =>
      Effect.suspend(() => {
        state.ledgerWrites++;
        return base.admit(message, cut);
      }),
    admitWithStart: (message, start, cut) => mailboxWrite(base.admitWithStart(message, start, cut)),
    appendMailboxAck: (ack, cut) => mailboxWrite(base.appendMailboxAck(ack, cut)),
    mailboxAt: (name, cut) =>
      Effect.suspend(() => {
        state.mailboxReads++;
        return base.mailboxAt(name, cut);
      }),
    mailboxCandidatesAt: (from, cut) =>
      Effect.gen(function* () {
        const hold = state.holdCandidates;
        delete state.holdCandidates;
        if (hold !== undefined) {
          state.fired.candidates++;
          yield* hold();
        }
        return yield* base.mailboxCandidatesAt(from, cut);
      }),
    appendCommand: (operation, command) =>
      Effect.suspend(() => {
        state.ledgerWrites++;
        return base.appendCommand(operation, command);
      }),
    log: (t) =>
      Effect.suspend(() =>
        state.failLog
          ? Effect.fail(new LedgerError({ message: "Synthetic standing unavailable." }))
          : base.log(t)
      ),
    // The seams sit on the pinned slice every mailbox read and observation takes.
    readAt: (from, cut) =>
      Effect.gen(function* () {
        state.reads++;
        const before = state.beforeRead;
        delete state.beforeRead;
        if (before !== undefined) {
          state.fired.before++;
          yield* before();
        }
        if (state.failRead) {
          state.fired.fail++;
          return yield* new LedgerError({ message: "Synthetic incomplete read." });
        }
        const slice = yield* base.readAt(from, cut);
        const after = state.afterRead;
        delete state.afterRead;
        if (after !== undefined) {
          state.fired.after++;
          yield* after();
        }
        return slice;
      }),
    presenceAt: (at) =>
      Effect.gen(function* () {
        if (state.failPresence)
          return yield* new LedgerError({ message: "Synthetic incomplete presence." });
        const read = yield* base.presenceAt(at);
        const result = {
          ...read,
          cut: { ...read.cut, incarnation: state.replacement ?? read.cut.incarnation },
        };
        const after = state.afterPresence;
        delete state.afterPresence;
        if (after !== undefined) yield* after();
        return result;
      }),
    changes: silent ? Stream.never : base.changes,
  });
  const services = Layer.mergeAll(
    Layer.succeed(Ledger, ledger),
    Layer.succeed(QueryGateway, gateway)
  );
  const runtime = ManagedRuntime.make(
    layerBus("fixture-installation").pipe(Layer.provideMerge(services))
  );
  cleanups.push(() => runtime.dispose());
  const bus = await runtime.runPromise(BusFixture);
  const run = <A, E>(effect: Effect.Effect<A, E, Ledger | QueryGateway>) =>
    runtime.runPromise(effect);
  const joinAs = (
    name = address,
    owner = session,
    runtime: "claude" | "other" = "other",
    extra: Partial<JoinInput> = {}
  ) =>
    run(
      bus.join({
        address: name,
        session: owner,
        runtime,
        cwd: "/missing-fixture-directory",
        ...extra,
      })
    );
  await joinAs(address, session, ownerRuntime);
  await joinAs(sender, "fixture-sender");
  const observe = (extra: Partial<ObserveWakeRequest> = {}) =>
    run(bus.observeWake({ address, session, ...extra }));
  const say = async (to: ReadonlyArray<string>, body = "mail", pierce?: ReadonlyArray<string>) => {
    const posted = await run(
      bus.publish({
        from: sender,
        session: "fixture-sender",
        to,
        body,
        ...(pierce === undefined ? {} : { pierce }),
      })
    );
    return posted.message;
  };
  /** The holder's stored position, read through the unwrapped ledger at a fresh cut. */
  const position = () =>
    store.runPromise(
      Effect.gen(function* () {
        const state = yield* base.mailboxAt(address, (yield* base.presenceAt()).cut);
        return state.status === "FOUND" ? Option.some(state.position) : Option.none<number>();
      })
    );
  const durable = async () => ({
    position: await position(),
    mailboxWrites: state.mailboxWrites,
    ledgerWrites: state.ledgerWrites,
    presence: await store.runPromise(base.presenceAt()),
    head: await store.runPromise(base.end),
  });
  return {
    dir,
    base,
    ledger,
    gateway,
    bus,
    run,
    runtime,
    state,
    position,
    joinAs,
    observe,
    say,
    durable,
    store,
  };
};

const bindingOnly = async (fixture: Awaited<ReturnType<typeof open>>) => {
  const forbidden = () =>
    Effect.die(new Error("Binding checks must not access mailbox, activity, queries or writes."));
  const ledger = Ledger.of({
    ...fixture.ledger,
    read: forbidden,
    readAt: forbidden,
    mailboxAt: forbidden,
    mailboxCandidatesAt: forbidden,
    mailboxReceiptAt: forbidden,
    admitWithStart: forbidden,
    appendMailboxAck: forbidden,
    log: forbidden,
    direct: forbidden,
    end: forbidden(),
    append: forbidden,
    admit: forbidden,
    appendCommand: forbidden,
    readCommand: forbidden,
    appendGuarded: forbidden,
    guardedPoint: forbidden,
    changes: Stream.never,
  });
  const services = Layer.mergeAll(
    Layer.succeed(Ledger, ledger),
    Layer.succeed(
      QueryGateway,
      QueryGateway.of({
        ...fixture.gateway,
        pin: forbidden(),
        jsonld: forbidden,
        sparql: forbidden,
      })
    )
  );
  const runtime = ManagedRuntime.make(
    layerBus("fixture-installation").pipe(Layer.provide(services))
  );
  cleanups.push(() => runtime.dispose());
  const bus = await runtime.runPromise(BusFixture);
  return {
    check: (expectedBinding: (typeof WakeBindingCheck.Type)["binding"], owner = session) =>
      runtime.runPromise(bus.checkWakeBinding({ address, session: owner, expectedBinding })),
    refused: (expectedBinding: (typeof WakeBindingCheck.Type)["binding"], owner = session) =>
      runtime.runPromise(
        Effect.flip(bus.checkWakeBinding({ address, session: owner, expectedBinding }))
      ),
  };
};

test("wake timestamp follows eligible message time, not ledger order or observation time", async () => {
  const f = await open();
  await f.joinAs(address, session, "other", { topics: ["a", "b"] });
  const append = (id: string, to: string, ts: string) =>
    f.store.runPromise(
      f.base.append(
        new Message({ id, from: sender, to: [to], body: "private", kind: "message", ts })
      )
    );
  expect((await f.observe()).latestEligibleAt).toBeUndefined();
  await append("newer-first", "#b", "2026-12-01T01:00:00.123456+01:00");
  await append("equal-time", "#b", "2026-12-01T00:00:00.123456000Z");
  await append("slightly-older", "#b", "2026-12-01T00:00:00.123455Z");
  await append("older-last", "#a", "2026-01-01T00:00:00Z");
  const first = await f.observe();
  expect(first.latestEligibleAt).toBe("2026-12-01T00:00:00.123456Z");
  if (first.nextCoverage === undefined) throw new Error("Missing coverage.");
  await f.say(["fixture/unrelated"]);
  const repeated = await f.observe({ previousCoverage: first.nextCoverage });
  expect(repeated.latestEligibleAt).toBe(first.latestEligibleAt);
  expect(repeated.nextCoverage).toEqual(first.nextCoverage);
  await f.run(
    f.bus.activity({
      address,
      session,
      operation: Bun.randomUUIDv7(),
      mutes: [{ scope: "topic", topic: "b" }],
    })
  );
  const muted = await f.observe({ previousCoverage: first.nextCoverage });
  expect(muted).toMatchObject({
    ready: true,
    news: false,
    latestEligibleAt: "2026-01-01T00:00:00.000Z",
  });
  expect(muted.nextCoverage).toEqual(first.nextCoverage);
  await f.run(f.bus.activity({ address, session, operation: Bun.randomUUIDv7(), mutes: [] }));
  expect((await f.observe({ previousCoverage: first.nextCoverage })).latestEligibleAt).toBe(
    first.latestEligibleAt
  );
  await append("broken", "#a", "2026-02-30T00:00:00Z");
  const before = await f.durable();
  expect((await f.run(Effect.flip(f.bus.observeWake({ address, session }))))._tag).toBe(
    "LedgerError"
  );
  expect(await f.durable()).toEqual(before);
});

test("wake timestamp updates on later maxima and canonicalizes equal instants in either order", async () => {
  const timestamps = [
    "2026-01-01T00:00:00Z",
    "2026-12-01T00:00:00.123455Z",
    "2026-12-01T00:00:00.123456Z",
    "2026-12-01T01:00:00.123456000+01:00",
  ];
  const maximum = "2026-12-01T00:00:00.123456Z";
  for (const [ordered, expected] of [
    [timestamps, ["2026-01-01T00:00:00.000Z", "2026-12-01T00:00:00.123455Z", maximum, maximum]],
    [[...timestamps].reverse(), [maximum, maximum, maximum, maximum]],
  ] as const) {
    const f = await open();
    for (const [index, ts] of ordered.entries()) {
      await f.store.runPromise(
        f.base.append(
          new Message({
            id: `timestamp-order-${index}`,
            from: sender,
            to: [address],
            body: "private",
            kind: "message",
            ts,
          })
        )
      );
      expect((await f.observe()).latestEligibleAt).toBe(expected[index]);
    }
  }
});

test("masked invalid timestamps never enter eligible wake time or retained coverage", async () => {
  const f = await open();
  await f.joinAs(address, session, "other", { topics: ["a", "b"] });
  const activity = (mutes: ReadonlyArray<{ readonly scope: "topic"; readonly topic: string }>) =>
    f.run(f.bus.activity({ address, session, operation: Bun.randomUUIDv7(), mutes }));
  await activity([{ scope: "topic", topic: "b" }]);
  await f.store.runPromise(
    f.base.append(
      new Message({
        id: "valid-a",
        from: sender,
        to: ["#a"],
        body: "valid",
        kind: "message",
        ts: "2026-01-01T00:00:00Z",
      })
    )
  );
  await f.store.runPromise(
    f.base.append(
      new Message({
        id: "invalid-b",
        from: sender,
        to: ["#b"],
        body: "invalid",
        kind: "message",
        ts: "not-an-iso-time",
      })
    )
  );
  let before = await f.durable();
  const first = await f.observe();
  expect(first).toMatchObject({
    ready: true,
    news: true,
    latestEligibleAt: "2026-01-01T00:00:00.000Z",
    nextCoverage: { rung: ["valid-a"] },
  });
  if (first.nextCoverage === undefined) throw new Error("Missing coverage.");
  expect(await f.durable()).toEqual(before);

  await activity([
    { scope: "topic", topic: "a" },
    { scope: "topic", topic: "b" },
  ]);
  before = await f.durable();
  const suppressed = await f.observe({ previousCoverage: first.nextCoverage });
  expect(suppressed).toMatchObject({ ready: false, news: false, nextCoverage: first.nextCoverage });
  expect(suppressed).not.toHaveProperty("latestEligibleAt");
  expect(await f.durable()).toEqual(before);

  await activity([{ scope: "topic", topic: "a" }]);
  before = await f.durable();
  expect(
    (
      await f.run(
        Effect.flip(f.bus.observeWake({ address, session, previousCoverage: first.nextCoverage }))
      )
    )._tag
  ).toBe("LedgerError");
  expect(await f.durable()).toEqual(before);
});

test("unavailable standing preserves direct-only capture but refuses ambient-only observation", async () => {
  const f = await open();
  await f.joinAs(address, session, "other", { topics: ["ambient"] });
  await f.store.runPromise(
    f.base.append(
      new Message({
        id: "direct-valid",
        from: sender,
        to: [address],
        body: "direct",
        kind: "message",
        ts: "2026-01-01T00:00:00Z",
      })
    )
  );
  await f.store.runPromise(
    f.base.append(
      new Message({
        id: "ambient-invalid",
        from: sender,
        to: ["#ambient"],
        body: "ambient",
        kind: "message",
        ts: "not-an-iso-time",
      })
    )
  );
  f.state.failLog = true;
  let before = await f.durable();
  const captured = await f.observe();
  expect(captured).toMatchObject({
    ready: true,
    news: true,
    latestEligibleAt: "2026-01-01T00:00:00.000Z",
    nextCoverage: { rung: ["direct-valid"] },
  });
  expect(await f.durable()).toEqual(before);
  const only = await bindingOnly(f);
  expect((await only.check(captured.binding)).binding).toEqual(captured.binding);
  expect(await f.durable()).toEqual(before);

  expect((await f.run(takeMail(f.bus, address, session, 1))).map(({ id }) => id)).toEqual([
    "direct-valid",
  ]);
  before = await f.durable();
  const error = await f.run(Effect.flip(f.bus.observeWake({ address, session })));
  expect(error._tag).toBe("LedgerError");
  expect(error.message).toBe("Synthetic standing unavailable.");
  expect(await f.durable()).toEqual(before);
  expect((await only.check(captured.binding)).binding).toEqual(captured.binding);
  expect(await f.durable()).toEqual(before);
});

for (const kind of ["jsonl", "fluree"])
  describe(`pure wake observation (${kind})`, () => {
    test("binding checks use complete presence only, never read a mailbox and fence lifecycle changes", async () => {
      const f = await open(kind);
      const presence = await f.store.runPromise(f.base.presenceAt());
      const holder = presence.entries.find((entry) => entry.from === address);
      if (!holder) throw new Error("Missing fixture holding.");
      const binding = Schema.decodeUnknownSync(WakeBindingCheck.fields.binding)({
        address,
        session,
        runtime: "other",
        installation: "fixture-installation",
        incarnation: presence.cut.incarnation,
        run: holder.id,
      });
      const only = await bindingOnly(f);
      const before = await f.durable();
      // Every mailbox read and write is forbidden to the binding check, so it cannot depend on one.
      expect(await only.check(binding)).toEqual({ binding, observationCut: presence.cut });
      expect(await f.durable()).toEqual(before);
      await f.joinAs(address, session, "other", { topics: ["renewed"] });
      expect((await only.check(binding)).binding).toEqual(binding);
      for (const field of [
        "address",
        "session",
        "runtime",
        "installation",
        "incarnation",
        "run",
      ] as const) {
        const bad = Schema.decodeUnknownSync(WakeBindingCheck.fields.binding)({
          ...binding,
          [field]: field === "runtime" ? "claude" : "wrong",
        });
        expect((await only.refused(bad))._tag).toBe("InvalidQuery");
      }
      f.state.failPresence = true;
      expect((await only.refused(binding))._tag).toBe("LedgerError");
      delete f.state.failPresence;
      expect((await only.refused(binding, "intruder"))._tag).toBe("NotOwner");
      await f.joinAs(address, session, "other", { replay: true });
      expect((await only.refused(binding))._tag).toBe("InvalidQuery");
      const replay = (await f.observe()).binding;
      await f.run(f.bus.leave(address, session));
      expect((await only.refused(replay))._tag).toBe("NotJoined");
      await f.joinAs();
      expect((await only.refused(replay))._tag).toBe("InvalidQuery");
      const current = (await f.observe()).binding;
      f.state.afterPresence = () =>
        Effect.promise(async () => {
          const read = await f.store.runPromise(f.base.presenceAt());
          const peer = read.entries.filter((entry) => entry.from === address).at(-1);
          if (!peer?.presence) throw new Error("Missing current fixture holding.");
          await f.store.runPromise(
            f.base.append(
              new Message({
                ...peer,
                id: Bun.randomUUIDv7(),
                presence: new Presence({ ...peer.presence, session: "successor" }),
              })
            )
          );
        });
      expect((await only.refused(current))._tag).toBe("NotOwner");
      await f.joinAs(address, session, "other", {
        takeover: (await f.run(f.bus.peers)).find((peer) => peer.address === address)?.joinId,
      });
      expect((await only.refused(current))._tag).toBe("InvalidQuery");
      const replacement = (await f.observe()).binding;
      f.state.afterPresence = () =>
        Effect.sync(() => {
          f.state.replacement = "same-head-replacement";
        });
      expect((await only.refused(replacement))._tag).toBe("InvalidQuery");
    });

    test("empty unrelated scans, successful observations and refusals never write, and coverage is caller-retained", async () => {
      const f = await open(kind);
      await f.say(["somebody/else"]);
      const before = await f.durable();
      expect(await f.observe()).toMatchObject({ ready: false, news: false });
      expect(await f.observe()).not.toHaveProperty("nextCoverage");
      expect(await f.durable()).toEqual(before);
      const a = await f.say([address]);
      const b = await f.say([address]);
      const initial = await f.observe();
      expect(initial).toMatchObject({
        ready: true,
        news: true,
        binding: { address, session, runtime: "other", installation: "fixture-installation" },
        nextCoverage: { cursor: Option.getOrThrow(before.position), rung: [a.id, b.id] },
      });
      const holder = (await f.run(f.bus.peers)).find((peer) => peer.address === address);
      if (holder === undefined) throw new Error("Missing holder.");
      expect(initial.binding.run).toBe(holder.joinId);
      expect(initial.binding.incarnation).toBe(initial.observationCut.incarnation);
      const covered = initial.nextCoverage;
      if (covered === undefined) throw new Error("Missing complete coverage.");
      Object.freeze(covered.rung);
      Object.freeze(covered.binding);
      Object.freeze(covered);
      const stable = await f.durable();
      expect(await f.observe({ previousCoverage: covered })).toMatchObject({
        ready: true,
        news: false,
        nextCoverage: covered,
      });
      expect(await f.observe()).toMatchObject({ ready: true, news: true });
      for (const owner of [undefined, "", "$UNEXPANDED", "intruder"]) {
        expect(
          (
            await f.run(
              Effect.flip(
                f.bus.observeWake({ address, ...(owner === undefined ? {} : { session: owner }) })
              )
            )
          )._tag
        ).toBe("NotOwner");
      }
      f.state.failRead = true;
      const failedBefore = f.state.fired.fail;
      expect((await f.run(Effect.flip(f.bus.observeWake({ address, session }))))._tag).toBe(
        "LedgerError"
      );
      expect(f.state.fired.fail).toBeGreaterThan(failedBefore);
      delete f.state.failRead;
      expect(await f.durable()).toEqual(stable);
      expect((await f.run(takeMail(f.bus, address, session))).map((message) => message.id)).toEqual(
        [a.id, b.id]
      );
      const consumed = await f.durable();
      expect(await f.observe({ previousCoverage: covered })).toMatchObject({
        ready: false,
        news: false,
        nextCoverage: covered,
      });
      expect(await f.durable()).toEqual(consumed);
    });

    test("same-run renewal preserves binding; replay, leave/rejoin, runtime and takeovers fence it", async () => {
      const f = await open(kind);
      const original = await f.observe();
      await f.joinAs(address, session, "other", { topics: ["reviews"] });
      expect((await f.observe({ expectedBinding: original.binding })).binding).toEqual(
        original.binding
      );
      await f.joinAs(address, session, "other", { replay: true });
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: original.binding }))
          )
        )._tag
      ).toBe("InvalidQuery");
      const replay = await f.observe();
      await f.run(f.bus.leave(address, session));
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: replay.binding }))
          )
        )._tag
      ).toBe("NotJoined");
      await f.joinAs();
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: replay.binding }))
          )
        )._tag
      ).toBe("InvalidQuery");
      const live = await f.observe();
      await f.joinAs(address, session, "claude", {
        takeover: (await f.run(f.bus.peers)).find((peer) => peer.address === address)?.joinId,
      });
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: live.binding }))
          )
        )._tag
      ).toBe("InvalidQuery");
      let holder = (await f.run(f.bus.peers)).find((peer) => peer.address === address);
      await f.joinAs(address, "successor", "other", { takeover: holder?.joinId });
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: live.binding }))
          )
        )._tag
      ).toBe("NotOwner");
      holder = (await f.run(f.bus.peers)).find((peer) => peer.address === address);
      await f.joinAs(address, session, "other", { takeover: holder?.joinId });
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: live.binding }))
          )
        )._tag
      ).toBe("InvalidQuery");
      const renewed = await f.observe();
      for (const field of [
        "address",
        "session",
        "runtime",
        "installation",
        "incarnation",
        "run",
      ] as const) {
        const stale = { ...renewed.binding, [field]: field === "runtime" ? "claude" : "stale" };
        // Decode the adversarial binding through the public schema rather than assert its type.
        const input = Schema.decodeUnknownSync(
          Schema.Struct({ binding: WakeObservation.fields.binding })
        )({ binding: stale });
        expect(
          (
            await f.run(
              Effect.flip(f.bus.observeWake({ address, session, expectedBinding: input.binding }))
            )
          )._tag
        ).toBe("InvalidQuery");
      }
      // A holding from before mailbox positions, admitted with no start, has nothing to read from.
      const legacy = `${address}-legacy`;
      const current = (await f.store.runPromise(f.base.presenceAt())).entries.find(
        (entry) => entry.from === address
      );
      const held = current?.presence;
      if (current === undefined || held === undefined) throw new Error("Missing fixture holding.");
      const seeded = await f.store.runPromise(
        Effect.gen(function* () {
          const read = yield* f.base.presenceAt();
          return yield* f.base.admit(
            new Message({
              ...current,
              id: Bun.randomUUIDv7(),
              from: legacy,
              body: `${legacy} joined`,
              presence: new Presence({
                runtime: held.runtime,
                status: "joined",
                topics: [],
                session,
                ...(held.installation === undefined ? {} : { installation: held.installation }),
              }),
            }),
            read.cut
          );
        })
      );
      expect(seeded.status).toBe("ADMITTED");
      const legacyCut = (await f.store.runPromise(f.base.presenceAt())).cut;
      expect((await f.store.runPromise(f.base.mailboxAt(legacy, legacyCut))).status).toBe("ABSENT");
      expect((await f.run(Effect.flip(f.bus.observeWake({ address: legacy, session }))))._tag).toBe(
        "NotJoined"
      );
    });

    test("native eligibility and held-back coverage survive suppression, restoration and partial owner reads", async () => {
      const f = await open(kind);
      await f.joinAs(address, session, "other", { topics: ["a", "b"] });
      const activity = (input: Partial<ActivityInput>) =>
        f.run(f.bus.activity({ address, session, operation: Bun.randomUUIDv7(), ...input }));
      await activity({ mutes: [{ scope: "topic", topic: "b" }, { scope: "programme" }] });
      const a = await f.say(["#a", "*"]);
      const b = await f.say(["#b"]);
      const first = await f.observe();
      if (first.nextCoverage === undefined) throw new Error("Missing coverage.");
      expect(first.nextCoverage?.rung).toEqual([a.id]);
      await activity({ activity: "inactive" });
      expect(await f.observe({ previousCoverage: first.nextCoverage })).toMatchObject({
        ready: false,
        news: false,
        nextCoverage: first.nextCoverage,
      });
      await activity({ activity: "active" });
      expect(await f.observe({ previousCoverage: first.nextCoverage })).toMatchObject({
        ready: true,
        news: false,
      });
      await activity({ mutes: [] });
      const both = await f.observe({ previousCoverage: first.nextCoverage });
      if (both.nextCoverage === undefined) throw new Error("Missing coverage.");
      expect(both).toMatchObject({ ready: true, news: true, nextCoverage: { rung: [a.id, b.id] } });
      await f.run(takeMail(f.bus, address, session, 1));
      expect(await f.observe({ previousCoverage: both.nextCoverage })).toMatchObject({
        ready: true,
        news: true,
        nextCoverage: { rung: [b.id] },
      });
      await activity({
        activity: "inactive",
        mutes: [{ scope: "programme" }, { scope: "topic", topic: "a" }],
      });
      const pierced = await f.say(["#a"], "pierced", [address]);
      expect((await f.observe()).nextCoverage?.rung).toEqual([pierced.id]);
      const direct = await f.say([address], "direct");
      expect((await f.observe()).nextCoverage?.rung).toEqual([b.id, pierced.id, direct.id]);
      await f.run(f.bus.publish({ from: address, session, to: [address, "*"], body: "self" }));
      await f.say(["#unsubscribed"], "not ours");
      expect((await f.observe()).nextCoverage?.rung).toEqual([b.id, pierced.id, direct.id]);
    });

    test("independent writers during and after the slice cannot return mixed-owner or mixed-history evidence", async () => {
      const f = await open(kind);
      const original = await f.observe();
      await f.say([address]);
      const change = () =>
        Effect.promise(async () => {
          const peer = (await f.store.runPromise(f.base.presenceAt())).entries.find(
            (entry) => entry.from === address
          );
          if (!peer?.presence) throw new Error("Missing fixture join.");
          await f.store.runPromise(
            f.base.append(
              new Message({
                ...peer,
                id: Bun.randomUUIDv7(),
                presence: new Presence({ ...peer.presence, session: "successor" }),
              })
            )
          );
        });
      f.state.beforeRead = change;
      const firedBefore = f.state.fired.before;
      const before = await f.durable();
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: original.binding }))
          )
        )._tag
      ).toBe("NotOwner");
      expect(f.state.fired.before).toBe(firedBefore + 1);
      expect(f.state.mailboxWrites).toBe(before.mailboxWrites);
      expect(await f.position()).toEqual(before.position);
      // A same-owner return is still a new run, even when the original session returns.
      await f.joinAs(address, session, "other", {
        takeover: (await f.run(f.bus.peers)).find((peer) => peer.address === address)?.joinId,
      });
      const live = await f.observe();
      f.state.afterRead = change;
      const firedAfter = f.state.fired.after;
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: live.binding }))
          )
        )._tag
      ).toBe("NotOwner");
      expect(f.state.fired.after).toBe(firedAfter + 1);
      await f.joinAs(address, session, "other", {
        takeover: (await f.run(f.bus.peers)).find((peer) => peer.address === address)?.joinId,
      });
      const current = await f.observe();
      f.state.afterRead = () =>
        Effect.sync(() => {
          f.state.replacement = "new-history-at-same-head";
        });
      const firedReplacement = f.state.fired.after;
      expect(
        (
          await f.run(
            Effect.flip(f.bus.observeWake({ address, session, expectedBinding: current.binding }))
          )
        )._tag
      ).toBe("InvalidQuery");
      expect(f.state.fired.after).toBe(firedReplacement + 1);
    });
  });

test("observation changes neither holder activity diagnostics nor native hooks, marks or waiters", async () => {
  const f = await open("jsonl", false, "claude");
  const refused = () =>
    f.run(
      Effect.flip(f.bus.join({ address, runtime: "claude", session: "intruder", cwd: "/missing" }))
    );
  const diagnostic = await refused();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await f.observe();
  const captured = await f.observe();
  await f.run(f.bus.checkWakeBinding({ address, session, expectedBinding: captured.binding }));
  expect(await refused()).toEqual(diagnostic);
  expect((await f.joinAs(address, session, "claude")).hooked).toBeUndefined();
  await f.say([address]);
  await f.observe();
  await f.run(f.bus.checkWakeBinding({ address, session, expectedBinding: captured.binding }));
  expect((await f.run(f.bus.wake(session, 1))).addresses).toEqual([address]);
  await f.observe();
  expect((await f.run(f.bus.wake(session, 0.01))).addresses).toEqual([]);
  await f.run(
    Effect.scoped(
      Effect.gen(function* () {
        const pending = yield* Effect.forkChild(f.bus.wake(session, 3));
        yield* Effect.sleep("20 millis");
        yield* f.bus.observeWake({ address, session });
        yield* f.bus.checkWakeBinding({ address, session, expectedBinding: captured.binding });
        yield* f.bus.publish({
          from: sender,
          session: "fixture-sender",
          to: [address],
          body: "second",
        });
        expect(yield* Fiber.join(pending)).toMatchObject({
          addresses: [address],
          superseded: false,
        });
      })
    )
  );
});

test("bounded expiry freshly observes cursor-only progress and cancellation releases the address lock", async () => {
  const f = await open("jsonl", true);
  const a = await f.say([address]);
  const b = await f.say([address]);
  const initial = await f.observe();
  if (initial.nextCoverage === undefined) throw new Error("Missing coverage.");
  const previousCoverage = initial.nextCoverage;
  const entered = Deferred.makeUnsafe<void>();
  f.state.afterRead = () => Effect.asVoid(Deferred.succeed(entered, undefined));
  await f.run(
    Effect.scoped(
      Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(
          f.bus.observeWake({
            address,
            session,
            previousCoverage,
            timeoutSeconds: 0.05,
          })
        );
        yield* Deferred.await(entered);
        expect(f.state.fired.after).toBe(1);
        const taken = yield* takeMail(f.bus, address, session, 1);
        expect(taken.map((message) => message.id)).toEqual([a.id]);
        expect(yield* Fiber.join(waiting)).toMatchObject({
          ready: true,
          news: true,
          nextCoverage: { rung: [b.id] },
        });
        const gate = Deferred.makeUnsafe<void>();
        f.state.beforeRead = () => Effect.andThen(Deferred.succeed(gate, undefined), Effect.never);
        const cancelled = yield* Effect.forkChild(
          f.bus.observeWake({ address, session, timeoutSeconds: 1 })
        );
        yield* Deferred.await(gate);
        expect(f.state.fired.before).toBe(1);
        yield* Fiber.interrupt(cancelled);
        expect((yield* f.bus.observeWake({ address, session })).ready).toBe(true);
      })
    )
  );
});

test("foreign-installation holdings refuse before accessing their mailbox", async () => {
  const f = await open();
  const read = await f.store.runPromise(f.base.presenceAt());
  const peer = read.entries.find((entry) => entry.from === address);
  if (!peer?.presence) throw new Error("Missing join.");
  await f.store.runPromise(
    f.base.append(
      new Message({
        ...peer,
        id: Bun.randomUUIDv7(),
        presence: new Presence({ ...peer.presence, installation: "foreign" }),
      })
    )
  );
  const before = await f.durable();
  const only = await bindingOnly(f);
  const binding = Schema.decodeUnknownSync(WakeBindingCheck.fields.binding)({
    address,
    session,
    runtime: "other",
    installation: "fixture-installation",
    incarnation: read.cut.incarnation,
    run: peer.id,
  });
  expect((await only.refused(binding))._tag).toBe("InvalidQuery");
  const mailboxReads = f.state.mailboxReads;
  expect((await f.run(Effect.flip(f.bus.observeWake({ address, session }))))._tag).toBe(
    "InvalidQuery"
  );
  expect(f.state.reads).toBe(0);
  expect(f.state.mailboxReads).toBe(mailboxReads);
  expect(await f.durable()).toEqual(before);
});

test("binding request and complete duplicated result budgets refuse rather than shorten authority", async () => {
  const f = await open();
  const read = await f.store.runPromise(f.base.presenceAt());
  const peer = read.entries.find((entry) => entry.from === address);
  if (!peer?.presence) throw new Error("Missing fixture holding.");
  const run = "r".repeat(40_000);
  await f.store.runPromise(f.base.append(new Message({ ...peer, id: run })));
  const expected = Schema.decodeUnknownSync(WakeBindingCheck.fields.binding)({
    address,
    session,
    runtime: "other",
    installation: "fixture-installation",
    incarnation: read.cut.incarnation,
    run,
  });
  const only = await bindingOnly(f);
  const before = await f.durable();
  expect((await only.refused(expected))._tag).toBe("InvalidQuery");
  expect(
    (await only.refused({ ...expected, run: "r".repeat(MAX_WAKE_OBSERVATION_BYTES) }))._tag
  ).toBe("InvalidQuery");
  expect(await f.durable()).toEqual(before);
});

test("a wait fences its initial same-session run even if its first message slice times out", async () => {
  const f = await open("jsonl", true);
  const entered = Deferred.makeUnsafe<void>();
  f.state.beforeRead = () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never);
  await f.run(
    Effect.scoped(
      Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(
          Effect.result(f.bus.observeWake({ address, session, timeoutSeconds: 0.05 }))
        );
        yield* Deferred.await(entered);
        const peer = (yield* f.base.presenceAt()).entries.find((entry) => entry.from === address);
        if (!peer?.presence) throw new Error("Missing fixture join.");
        // Independent replay/new run; no change notification reaches the waiting observer.
        yield* f.base.append(new Message({ ...peer, id: Bun.randomUUIDv7() }));
        const result = yield* Fiber.join(waiting);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure._tag).toBe("InvalidQuery");
      })
    )
  );
});

test("a slice whose entry read fails while its concurrent candidate read is held fails whole and writes nothing", async () => {
  const f = await open("jsonl", true);
  await f.say([address]);
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const interrupted = Deferred.makeUnsafe<void>();
  // A failing assertion must never leave the held read waiting.
  cleanups.push(() => Effect.runPromise(Deferred.succeed(release, undefined)).then(() => {}));
  f.state.holdCandidates = () =>
    Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
    );
  // The entry read fails only once the competing candidate read has demonstrably started.
  f.state.beforeRead = () => Deferred.await(started);
  f.state.failRead = true;
  const before = await f.durable();
  const error = await f.run(Effect.flip(f.bus.observeWake({ address, session })));
  delete f.state.failRead;
  expect(f.state.fired).toMatchObject({ candidates: 1, before: 1, fail: 1 });
  expect(error._tag).toBe("LedgerError");
  expect(error.message).toBe("Synthetic incomplete read.");
  // The held read was abandoned rather than completed, and nothing was written.
  expect(await Effect.runPromise(Deferred.isDone(interrupted))).toBe(true);
  expect(await f.durable()).toEqual(before);
  // Released, the same mail is still there to observe.
  await Effect.runPromise(Deferred.succeed(release, undefined));
  expect((await f.observe()).ready).toBe(true);
});

test("complete input and coverage capacity refusals never truncate or store evidence", async () => {
  const f = await open();
  const initial = await f.observe();
  const previousCoverage = {
    binding: initial.binding,
    cursor: Option.getOrThrow(await f.position()),
    rung: ["duplicate", "duplicate"],
  };
  const before = await f.durable();
  for (const coverage of [
    previousCoverage,
    {
      ...previousCoverage,
      rung: Array.from({ length: MAX_WAKE_COVERAGE_IDS + 1 }, (_, index) => `id-${index}`),
    },
    { ...previousCoverage, rung: ["x".repeat(MAX_WAKE_OBSERVATION_BYTES)] },
  ]) {
    expect(
      (
        await f.run(
          Effect.flip(f.bus.observeWake({ address, session, previousCoverage: coverage }))
        )
      )._tag
    ).toBe("InvalidQuery");
  }
  await f.store.runPromise(
    f.base.append(
      new Message({
        id: 'escaped-"-\\-\u20ac'.repeat(5000),
        from: sender,
        to: [address],
        body: "small",
        kind: "message",
        ts: "2026-01-01T00:00:00Z",
      })
    )
  );
  const saved = await f.durable();
  expect((await f.run(Effect.flip(f.bus.observeWake({ address, session }))))._tag).toBe(
    "InvalidQuery"
  );
  expect(await f.durable()).toEqual(saved);
  expect(saved.mailboxWrites).toBe(before.mailboxWrites);
});

test("exact complete carrier budget admits multibyte escaped evidence and one byte less refuses", async () => {
  const f = await open();
  await f.store.runPromise(
    f.base.append(
      new Message({
        id: 'id-"-\\-\u20ac',
        from: sender,
        to: [address],
        body: "not returned",
        kind: "message",
        ts: "2026-01-01T00:00:00Z",
      })
    )
  );
  const payload = await f.observe();
  const maximum = Buffer.byteLength(
    JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: false,
    }),
    "utf8"
  );
  const before = await f.durable();
  expect(await f.observe({ maxResultBytes: maximum })).toEqual(payload);
  expect(
    (await f.run(Effect.flip(f.bus.observeWake({ address, session, maxResultBytes: maximum - 1 }))))
      ._tag
  ).toBe("InvalidQuery");
  expect(await f.durable()).toEqual(before);
});

test("output coverage admits every id at the cardinality bound and refuses one more without truncation", async () => {
  const f = await open();
  for (let index = 0; index < MAX_WAKE_COVERAGE_IDS; index++) {
    await f.store.runPromise(
      f.base.append(
        new Message({
          id: `short-${index}`,
          from: sender,
          to: [address],
          body: "mail",
          kind: "message",
          ts: "2026-01-01T00:00:00Z",
        })
      )
    );
  }
  const full = await f.observe();
  expect(full.nextCoverage?.rung).toEqual(
    Array.from({ length: MAX_WAKE_COVERAGE_IDS }, (_, index) => `short-${index}`)
  );
  await f.store.runPromise(
    f.base.append(
      new Message({
        id: "one-more",
        from: sender,
        to: [address],
        body: "mail",
        kind: "message",
        ts: "2026-01-01T00:00:00Z",
      })
    )
  );
  const before = await f.durable();
  expect((await f.run(Effect.flip(f.bus.observeWake({ address, session }))))._tag).toBe(
    "InvalidQuery"
  );
  expect(await f.durable()).toEqual(before);
});

test("captured authority survives reads, mutes, inactivity and oversized new capture evidence", async () => {
  const f = await open();
  await f.say([address], "E1 source mail");
  const captured = await f.observe();
  const checkpoint = JSON.stringify(captured.nextCoverage);
  const only = await bindingOnly(f);
  await f.run(takeMail(f.bus, address, session));
  expect((await only.check(captured.binding)).binding).toEqual(captured.binding);
  await f.run(
    f.bus.activity({
      address,
      session,
      operation: Bun.randomUUIDv7(),
      activity: "inactive",
      mutes: [{ scope: "programme" }],
    })
  );
  expect((await only.check(captured.binding)).binding).toEqual(captured.binding);
  expect(await f.observe()).toMatchObject({ ready: false, news: false });
  for (let index = 0; index <= MAX_WAKE_COVERAGE_IDS; index++) {
    await f.store.runPromise(
      f.base.append(
        new Message({
          id: `new-${index}`,
          from: sender,
          to: [address],
          body: "new mail",
          kind: "message",
          ts: "2026-01-01T00:00:00Z",
        })
      )
    );
  }
  const before = await f.durable();
  expect((await f.run(Effect.flip(f.bus.observeWake({ address, session }))))._tag).toBe(
    "InvalidQuery"
  );
  expect((await only.check(captured.binding)).binding).toEqual(captured.binding);
  expect(JSON.stringify(captured.nextCoverage)).toBe(checkpoint);
  expect(await f.durable()).toEqual(before);
});

test("official SDK sees a pure native-only tool, complete duplicated content and typed refusals", async () => {
  const f = await open();
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(probe.url.port);
  probe.stop(true);
  const environment = Layer.succeedContext(await f.runtime.context());
  const server = ManagedRuntime.make(
    Serve.layerHttp({ port, version: "test" }).pipe(Layer.provide(environment))
  );
  cleanups.push(() => server.dispose());
  await server.runPromise(Effect.void);
  const client = new Client({ name: "wake-observation-fixture", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  const { tools } = await client.listTools();
  const tool = tools.find((entry) => entry.name === "bus_observe_wake");
  expect(tool?.annotations).toMatchObject({
    readOnlyHint: true,
    openWorldHint: false,
    destructiveHint: false,
  });
  expect(tool?.inputSchema.properties).toHaveProperty("expectedBinding");
  expect(tool?.outputSchema?.required).toContain("observationCut");
  const hosted = peerTools(async () => {
    throw new Error("Must not forward.");
  }, "/fixture").map((entry) => entry.name);
  expect(hosted).not.toContain("bus_observe_wake");
  expect(hosted).not.toContain("bus_check_wake_binding");
  await f.say([address], 'body-not-returned-"-\\-\u20ac');
  const response = await client.callTool({
    name: "bus_observe_wake",
    arguments: { address, session },
  });
  expect(response.isError).toBe(false);
  const decoded = Schema.decodeUnknownSync(WakeObservation)(response.structuredContent);
  const checkTool = tools.find((entry) => entry.name === "bus_check_wake_binding");
  expect(checkTool?.annotations).toMatchObject({
    readOnlyHint: true,
    openWorldHint: false,
    destructiveHint: false,
  });
  expect(checkTool?.inputSchema.required).toContain("expectedBinding");
  const checked = await client.callTool({
    name: "bus_check_wake_binding",
    arguments: { address, session, expectedBinding: decoded.binding },
  });
  expect(checked.isError).toBe(false);
  const bindingResult = Schema.decodeUnknownSync(WakeBindingCheck)(checked.structuredContent);
  expect(bindingResult.binding).toEqual(decoded.binding);
  expect(checked.content).toEqual([{ type: "text", text: JSON.stringify(bindingResult) }]);
  for (const extra of [
    { previousCoverage: decoded.nextCoverage },
    { timeoutSeconds: 1 },
    { ready: true },
    { bindingOnly: true },
  ]) {
    const refused = await client.callTool({
      name: "bus_check_wake_binding",
      arguments: { address, session, expectedBinding: decoded.binding, ...extra },
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
  }
  expect(response.content).toEqual([{ type: "text", text: JSON.stringify(decoded) }]);
  expect(JSON.stringify(response)).not.toContain("body-not-returned");
  expect(Buffer.byteLength(JSON.stringify(response), "utf8")).toBeLessThanOrEqual(
    MAX_WAKE_OBSERVATION_BYTES
  );
  for (const args of [
    { address, session: "intruder" },
    { address, session, timeoutSeconds: 51 },
    { address, session, unknown: true },
  ]) {
    const refused = await client.callTool({ name: "bus_observe_wake", arguments: args });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
  }
});
