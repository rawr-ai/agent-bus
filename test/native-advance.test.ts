import { expect, test } from "bun:test";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, ManagedRuntime, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Bus from "../src/Bus.ts";
import { Message, MessageJson } from "../src/domain.ts";
import { layerFluree, toNode } from "../src/Fluree.ts";
import { MAILBOX_WINDOW } from "../src/history-windows.ts";
import { Ledger, messageIri } from "../src/Ledger.ts";
import { type FileFlureeServer, startFileFlureeServer } from "./fluree-file-server.ts";
import { flureeBin, insertRaw } from "./fluree-server.ts";

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
const inbox = "codex/advance";
const session = "advance-thread";
const claudeInbox = "claude/advance";
const claudeSession = "advance-claude-session";
const topic = "advance";
const siblingRecipient = "codex/other";
const threshold = 256 * 1024;

const fixtureId = (order: number) =>
  `01a271d9-5c00-7000-8000-${order.toString(16).padStart(12, "0")}`;

const node = (id: string, to: ReadonlyArray<string>, pierce?: ReadonlyArray<string>) => {
  const message = new Message({
    id,
    ts: "2026-12-14T00:00:00.000Z",
    from: "fixture/sender",
    to,
    ...(pierce === undefined ? {} : { pierce }),
    kind: "message",
    body: id,
  });
  return toNode(message, Schema.encodeSync(MessageJson)(message));
};

const decodeInfo = Schema.decodeUnknownSync(
  Schema.Struct({
    ledger: Schema.Struct({ t: Schema.Int, "index-t": Schema.optionalKey(Schema.Int) }),
  })
);

const exerciseWake = async (server: FileFlureeServer) => {
  const config = server.freshLedger("native-advance");
  const api = `${config.url}/v1/fluree`;
  const name = encodeURIComponent(config.ledger);
  const headers = { authorization: `Bearer ${config.token}` };
  const info = async () => {
    const response = await server.fetch(`${api}/info/${name}`, { headers });
    if (!response.ok) throw new Error("Could not read the fixture index.");
    return decodeInfo(await response.json());
  };
  const waitForIndex = async (through: number) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await info()).ledger["index-t"] === through) return;
      await Bun.sleep(50);
    }
    throw new Error(`The fixture did not index t=${through}.`);
  };
  const store = layerFluree(config, { unfilteredHistory: true }).pipe(Layer.provide(platform));
  const carrierScans: Array<{ from: number; through: number; signed: boolean }> = [];
  const windows: Array<{
    from: number;
    through: number;
    guardAfter: number | undefined;
    changed: ReadonlyArray<string> | undefined;
  }> = [];
  let acknowledgements = 0;
  let wrongCommitAt: number | undefined;
  let refuseConfirmationAt: number | undefined;
  let omitIndex = false;
  const controlled = Layer.effect(
    Ledger,
    Effect.map(Ledger, (base) => {
      const window = base.mailboxWindowAt;
      if (window === undefined) throw new Error("The fixture needs bounded mailbox history.");
      return Ledger.of({
        ...base,
        // Each wake visits once, even when no address is ready.
        changes: Stream.empty,
        nativeCommitFor: (cut) =>
          cut.head === wrongCommitAt ? "fixture:wrong-cid" : base.nativeCommitFor?.(cut),
        nativeIndexFor: (cut) => (omitIndex ? undefined : base.nativeIndexFor?.(cut)),
        sourceCommitAt: (cut) =>
          cut.head === refuseConfirmationAt
            ? Effect.succeed("fixture:unconfirmed")
            : base.sourceCommitAt(cut),
        readAt: (from, cut, signed) =>
          base.readAt(from, cut, signed).pipe(
            Effect.tap((slice) =>
              Effect.sync(() => {
                carrierScans.push({
                  from,
                  through: cut.head,
                  signed: slice.assertionsOnly === true,
                });
              })
            )
          ),
        mailboxWindowAt: (from, cut, guardAfter) =>
          window(from, cut, guardAfter).pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (result !== undefined) {
                  windows.push({ from, through: cut.head, guardAfter, changed: result.changed });
                }
              })
            )
          ),
        appendMailboxAck: (record, cut) =>
          Effect.sync(() => acknowledgements++).pipe(
            Effect.andThen(base.appendMailboxAck(record, cut))
          ),
      });
    })
  ).pipe(Layer.provideMerge(store));
  const makeRuntime = () =>
    ManagedRuntime.make(
      Bus.layer("advance-fixture").pipe(Layer.provideMerge(controlled), Layer.provide(platform))
    );
  const runtime = makeRuntime();
  const bus = <A, E>(fn: (service: Bus.Bus["Service"]) => Effect.Effect<A, E>, on = runtime) =>
    on.runPromise(Effect.flatMap(Bus.Bus, fn));
  const head = () => runtime.runPromise(Effect.flatMap(Ledger, (ledger) => ledger.end));
  const mailbox = (address = inbox) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const ledger = yield* Ledger;
        const { cut } = yield* ledger.presenceAt();
        return yield* ledger.mailboxAt(address, cut);
      })
    );
  let nudges = 0;
  let idle = 0;
  const deliver = (on = runtime) =>
    bus(
      (service) =>
        service.deliverWake(
          inbox,
          ({ messages, unread, cursor }) =>
            Effect.sync(() => {
              nudges++;
              return { eligible: messages.map(({ id }) => id), unread, cursor };
            }),
          {
            idle: () =>
              Effect.sync(() => {
                idle++;
              }),
          }
        ),
      on
    );
  const expectGuardedTail = (from: number, through: number, guardAfter: number) => {
    expect(windows.splice(0)).toContainEqual(
      expect.objectContaining({ from, through, guardAfter })
    );
    expect(carrierScans.splice(0)).toEqual([]);
  };
  const expectNoHistory = () => {
    expect(windows.splice(0)).toEqual([]);
    expect(carrierScans.splice(0)).toEqual([]);
  };
  const expectClaudeWake = async (addresses: string[] = [], fresh = false) => {
    expect(await bus((service) => service.wake(claudeSession, 5, fresh))).toEqual({
      addresses,
      owns: true,
      superseded: false,
    });
  };
  try {
    await bus((service) =>
      service.join({
        address: claudeInbox,
        session: claudeSession,
        runtime: "claude",
        cwd: process.cwd(),
        topics: [],
      })
    );
    await bus((service) =>
      service.join({
        address: inbox,
        session,
        codexThreadId: session,
        runtime: "codex",
        cwd: process.cwd(),
        topics: [topic],
      })
    );
    await bus((service) =>
      service.activity({
        address: inbox,
        session,
        activity: "inactive",
        operation: Bun.randomUUIDv7(),
      })
    );
    const start = await mailbox();
    if (start.status !== "FOUND") throw new Error("The inbox has no receipt.");
    const position = start.position;
    const claudeStart = await mailbox(claudeInbox);
    if (claudeStart.status !== "FOUND") throw new Error("The Claude inbox has no receipt.");
    const claudeBoundary = claudeStart.position + MAILBOX_WINDOW;

    const ambient = fixtureId(10);
    const sibling = node(fixtureId(20), [siblingRecipient]);
    const lowSibling = node(fixtureId(5), [siblingRecipient]);
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@graph": [node(ambient, [`#${topic}`]), sibling, lowSibling],
    });
    const originalGroup = await head();
    const boundary = position + MAILBOX_WINDOW;
    const seed = boundary + 1;
    for (let t = originalGroup + 1; t < seed; t++) {
      await insertRaw(config, { "@id": `urn:fixture:gap:${t}`, "urn:fixture:step": t });
    }
    const tail = fixtureId(25);
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@graph": [
        node(tail, [`#${topic}`]),
        node(fixtureId(26), [siblingRecipient]),
        { "@id": "urn:fixture:publish-index", "urn:fixture:payload": "x".repeat(2 * threshold) },
      ],
    });
    expect(await head()).toBe(seed);
    await waitForIndex(seed);
    expect(seed).toBeGreaterThan(claudeBoundary);
    expect(await deliver()).toBeUndefined();
    expect({ nudges, idle }).toEqual({ nudges: 0, idle: 0 });
    await expectClaudeWake();
    expect(carrierScans.splice(0)).toEqual([
      { from: position, through: seed, signed: true },
      { from: claudeStart.position, through: seed, signed: true },
    ]);
    expect(await deliver()).toBeUndefined();
    await expectClaudeWake();
    expectNoHistory();
    expect({ nudges, idle }).toEqual({ nudges: 0, idle: 0 });

    // Hiding coverage forces a fresh scan even though the native commit still matches.
    omitIndex = true;
    expect(await deliver()).toBeUndefined();
    expect(carrierScans.splice(0)).toContainEqual({ from: position, through: seed, signed: false });
    omitIndex = false;
    expect(await deliver()).toBeUndefined();
    expect(carrierScans.splice(0)).toContainEqual({ from: position, through: seed, signed: true });

    const pierced = fixtureId(30);
    await insertRaw(config, node(pierced, [`#${topic}`], [inbox]));
    const next = seed + 1;
    expect((await info()).ledger).toEqual({ t: next, "index-t": seed });
    expect(await deliver()).toEqual({
      eligible: [pierced],
      unread: [ambient, tail, pierced],
      cursor: position,
    });
    expectGuardedTail(boundary, next, seed);
    await expectClaudeWake();
    expectGuardedTail(claudeBoundary, next, seed);

    const second = fixtureId(40);
    await insertRaw(config, node(second, [`#${topic}`, claudeInbox], [inbox]));
    const advanced = next + 1;
    const pending = {
      eligible: [pierced, second],
      unread: [ambient, tail, pierced, second],
      cursor: position,
    };
    expect(await deliver()).toEqual(pending);
    expectGuardedTail(boundary, advanced, seed);
    // The head is unchanged but still ahead of the index. That open window is reread.
    expect((await info()).ledger).toEqual({ t: advanced, "index-t": seed });
    expect(await deliver()).toEqual(pending);
    expectGuardedTail(boundary, advanced, seed);

    // Direct mail at this later cut cannot ring until its observed commit is confirmed.
    wrongCommitAt = advanced;
    await expectClaudeWake();
    wrongCommitAt = undefined;
    await expectClaudeWake([claudeInbox]);
    await expectClaudeWake();
    refuseConfirmationAt = advanced;
    await expectClaudeWake([], true);
    refuseConfirmationAt = undefined;
    await expectClaudeWake([claudeInbox], true);
    await expectClaudeWake();
    expect(await mailbox(claudeInbox)).toEqual(claudeStart);
    expect(await head()).toBe(advanced);
    windows.length = 0;
    carrierScans.length = 0;

    const retractRecipient = async (subject: string, recipient: string) => {
      const response = await server.fetch(`${api}/update?ledger=${name}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          "@context": sibling["@context"],
          delete: { "@id": subject, "bus:to": recipient },
        }),
      });
      await response.arrayBuffer();
      expect(response.ok).toBe(true);
    };
    // The closed proof covers this typed sibling even though its mail never went to the inbox.
    // Both edits occur between wakes, restoring the original route at the final cut.
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@id": lowSibling["@id"],
      "bus:to": inbox,
    });
    await retractRecipient(lowSibling["@id"], inbox);
    const restored = advanced + 2;
    expect(await head()).toBe(restored);

    const damage = `The complete mailbox group at t=${originalGroup}`;
    await expect(deliver()).rejects.toThrow(damage);
    const guarded = windows.find(
      ({ from, through, guardAfter }) =>
        from === boundary && through === restored && guardAfter === seed
    );
    expect(guarded?.changed?.slice().sort()).toEqual(
      [messageIri(pierced), messageIri(second), lowSibling["@id"]].sort()
    );
    expect(carrierScans).toContainEqual({ from: position, through: restored, signed: true });

    const cold = makeRuntime();
    try {
      await expect(deliver(cold)).rejects.toThrow(damage);
    } finally {
      await cold.dispose();
    }
    await expect(
      bus((service) => service.read({ address: inbox, session, peek: true }))
    ).rejects.toThrow(damage);
    expect({ nudges, idle, acknowledgements }).toEqual({ nudges: 3, idle: 0, acknowledgements: 0 });
    expect(await mailbox()).toEqual(start);
    expect(await head()).toBe(restored);
  } finally {
    await runtime.dispose();
  }
};

test("native Codex delivery and Claude wake extend indexed proof and refuse changed routes", async () => {
  if (!flureeBin) throw new Error("Missing Fluree executable.");
  const server = await startFileFlureeServer(flureeBin, threshold);
  try {
    await exerciseWake(server);
  } finally {
    await server.stop();
  }
}, 45_000);
