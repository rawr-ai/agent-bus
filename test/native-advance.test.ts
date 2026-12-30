import { expect, test } from "bun:test";
import { Message, MessageJson } from "@agent-bus/protocol/messages";
import { Ledger, type Pin } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, ManagedRuntime, Schema, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import { messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import { layerFluree } from "./fluree-fixture.ts";
import { freshLedger, insertRaw, retractRaw } from "./fluree-server.ts";

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
const inbox = "codex/advance";
const session = "advance-thread";
const claudeInbox = "claude/advance";
const claudeSession = "advance-claude-session";
const topic = "advance";
const siblingRecipient = "codex/other";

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

type Range = readonly [from: number, through: number];
type Advance = readonly [from: number, priorHead: number, through: number];

test("native Codex delivery and Claude wake extend complete proofs and refuse changed evidence", async () => {
  const config = await freshLedger("native-advance");
  const store = layerFluree(config, { unfilteredHistory: true }).pipe(Layer.provide(platform));
  const scans: Array<Range> = [];
  const advances: Array<Advance> = [];
  const presenceHeads: number[] = [];
  let changedRouteSubjects: ReadonlyArray<string> | undefined;
  let acknowledgements = 0;
  let wrongCommitAt: number | undefined;
  let refuseConfirmation = false;
  const controlled = Layer.effect(
    Ledger,
    Effect.map(Ledger, (base) => {
      const advance = base.mailboxAdvanceAt;
      if (advance === undefined) throw new Error("The fixture needs complete routing history.");
      // Fluree can read a real CID even when the current-tip response does not advertise it.
      const cids = new WeakMap<Pin, string>();
      return Ledger.of({
        ...base,
        // Each wake visits once, even when no address is ready.
        changes: Stream.empty,
        presenceAt: (at) =>
          base.presenceAt(at).pipe(
            Effect.tap(({ cut }) =>
              Effect.map(base.sourceCommitAt(cut), (cid) => {
                presenceHeads.push(cut.head);
                cids.set(cut, cid);
              })
            )
          ),
        nativeCommitFor: (cut) =>
          cut.head === wrongCommitAt ? "fixture:wrong-cid" : cids.get(cut),
        sourceCommitAt: (cut) =>
          refuseConfirmation ? Effect.succeed("fixture:unconfirmed") : base.sourceCommitAt(cut),
        mailboxEvidenceAt: (from, cut) =>
          Effect.sync(() => scans.push([from, cut.head])).pipe(
            Effect.andThen(base.mailboxEvidenceAt(from, cut))
          ),
        mailboxAdvanceAt: (from, priorHead, cut, accepts) =>
          Effect.sync(() => advances.push([from, priorHead, cut.head])).pipe(
            Effect.andThen(
              advance(from, priorHead, cut, (subjects) => {
                changedRouteSubjects = subjects;
                return accepts(subjects);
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
      layerBus("advance-fixture").pipe(Layer.provideMerge(controlled), Layer.provide(platform))
    );
  const runtime = makeRuntime();
  const bus = <A, E>(fn: (service: BusFixture["Service"]) => Effect.Effect<A, E>, on = runtime) =>
    on.runPromise(Effect.flatMap(BusFixture, fn));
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
  const expectScans = (ranges: Array<Range>, guarded: Array<Advance> = []) => {
    expect(scans.splice(0)).toEqual(ranges);
    expect(advances.splice(0)).toEqual(guarded);
  };
  const expectClaudeWake = async (at: number, addresses: string[] = [], fresh = false) => {
    presenceHeads.length = 0;
    expect(await bus((service) => service.wake(claudeSession, 5, fresh))).toEqual({
      addresses,
      owns: true,
      superseded: false,
    });
    // A new presence read under the address lock follows discovery, even with a warm proof.
    expect(presenceHeads).toEqual([at, at]);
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
    const claudeBoundary = claudeStart.position + 500;

    const ambient = fixtureId(10);
    const sibling = node(fixtureId(20), [siblingRecipient]);
    const lowSibling = node(fixtureId(5), [siblingRecipient]);
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@graph": [node(ambient, [`#${topic}`]), sibling, lowSibling],
    });
    const originalGroup = await head();
    // A different earlier commit must fail on each edit. Reuse the same closed window.
    const secondBody = node(fixtureId(6), [siblingRecipient]);
    const missingBody = node(fixtureId(7), [siblingRecipient]);
    const missingType = node(fixtureId(8), [siblingRecipient]);
    await insertRaw(config, secondBody);
    await insertRaw(config, missingBody);
    await insertRaw(config, missingType);
    const boundary = position + 500;
    const seed = boundary + 1;
    for (let t = (await head()) + 1; t < seed; t++) {
      await insertRaw(config, { "@id": `urn:fixture:gap:${t}`, "urn:fixture:step": t });
    }
    // The open tail belongs in unread mail. Including it in the next guard would force a rebuild.
    const tail = fixtureId(9);
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@graph": [node(tail, [`#${topic}`]), node(fixtureId(26), [siblingRecipient])],
    });
    expect(await head()).toBe(seed);
    expect(await deliver()).toBeUndefined();
    expect({ nudges, idle }).toEqual({ nudges: 0, idle: 0 });
    expectScans([[position, seed]]);
    expect(seed).toBeGreaterThan(claudeBoundary);
    await expectClaudeWake(seed);
    expectScans([[claudeStart.position, seed]]);
    await expectClaudeWake(seed);
    expectScans([]);

    const pierced = fixtureId(30);
    await insertRaw(config, node(pierced, [`#${topic}`], [inbox]));
    const next = seed + 1;
    expect(await deliver()).toEqual({
      eligible: [pierced],
      unread: [ambient, tail, pierced],
      cursor: position,
    });
    expect(changedRouteSubjects).toEqual([messageIri(pierced)]);
    expectScans([], [[boundary, seed, next]]);
    await expectClaudeWake(next);
    expectScans([], [[claudeBoundary, seed, next]]);

    const second = fixtureId(40);
    await insertRaw(config, node(second, [`#${topic}`, claudeInbox], [inbox]));
    const advanced = next + 1;
    const pending = {
      eligible: [pierced, second],
      unread: [ambient, tail, pierced, second],
      cursor: position,
    };
    expect(await deliver()).toEqual(pending);
    expectScans([], [[boundary, next, advanced]]);
    expect(await deliver()).toEqual(pending);
    expectScans([]);

    // Direct mail at this later cut cannot ring until its observed commit is confirmed.
    wrongCommitAt = advanced;
    await expectClaudeWake(advanced);
    expectScans([], [[claudeBoundary, next, advanced]]);
    wrongCommitAt = undefined;
    await expectClaudeWake(advanced, [claudeInbox]);
    expectScans([], [[claudeBoundary, next, advanced]]);
    await expectClaudeWake(advanced);
    expectScans([]);
    // A warm routing proof still needs the final cut check before a fresh wake.
    refuseConfirmation = true;
    await expectClaudeWake(advanced, [], true);
    expectScans([]);
    refuseConfirmation = false;
    await expectClaudeWake(advanced, [claudeInbox], true);
    expectScans([]);
    await expectClaudeWake(advanced);
    expectScans([]);
    expect(await mailbox(claudeInbox)).toEqual(claudeStart);
    expect(await head()).toBe(advanced);

    // An untyped subject also counts. This one sorts below every proved subject.
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@id": messageIri(fixtureId(0)),
      "bus:to": siblingRecipient,
    });
    const low = advanced + 1;
    expect(await deliver()).toEqual(pending);
    expectScans([[position, low]], [[boundary, advanced, low]]);

    // A refusal leaves the last valid proof in place. Check the full change set and
    // compare with a fresh reader after each edit, moving backwards through the groups.
    const context = sibling["@context"];
    const changes: Array<string> = [];
    const expectDamage = async (subject: string, at: number) => {
      changes.push(subject);
      const changed = await head();
      const damage = `The complete mailbox group at t=${at} `;
      await expect(deliver()).rejects.toThrow(damage);
      expect(changedRouteSubjects?.slice().sort()).toEqual(changes.slice().sort());
      expectScans([[position, changed]], [[boundary, low, changed]]);
      const cold = makeRuntime();
      try {
        await expect(deliver(cold)).rejects.toThrow(damage);
        expectScans([[position, changed]]);
      } finally {
        await cold.dispose();
      }
      expect({ nudges, idle, acknowledgements }).toEqual({
        nudges: 4,
        idle: 0,
        acknowledgements: 0,
      });
      expect(await mailbox()).toEqual(start);
      expect(await head()).toBe(changed);
    };

    await retractRaw(config, context, { "@id": missingType["@id"], "@type": "bus:Message" });
    await expectDamage(missingType["@id"], originalGroup + 3);
    await retractRaw(config, context, {
      "@id": missingBody["@id"],
      "bus:json": missingBody["bus:json"],
    });
    await expectDamage(missingBody["@id"], originalGroup + 2);
    await insertRaw(config, {
      "@context": context,
      "@id": secondBody["@id"],
      "bus:json": node(fixtureId(6), [inbox])["bus:json"],
    });
    await expectDamage(secondBody["@id"], originalGroup + 1);

    const extra = { "@id": lowSibling["@id"], "bus:to": inbox };
    await insertRaw(config, { "@context": context, ...extra });
    await retractRaw(config, context, extra);
    await expectDamage(lowSibling["@id"], originalGroup);
    await retractRaw(config, context, { "@id": sibling["@id"], "bus:to": siblingRecipient });
    await expectDamage(sibling["@id"], originalGroup);
  } finally {
    await runtime.dispose();
  }
}, 30_000);
