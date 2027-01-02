import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Message, MessageJson, Origin, Presence } from "@agent-bus/protocol/messages";
import { Ledger, QueryGateway } from "@agent-bus/store/contract";
import { makeRequestSummary } from "@agent-bus/store/providers/fluree/request-summary";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Deferred, Effect, Layer, ManagedRuntime, Option, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import {
  encodeMailboxFact,
  mailboxFactOf,
  mailboxServedDigest,
} from "../services/bus/src/service/model/policy/mailbox-record.ts";
import { latestPresences, runOf } from "../services/bus/src/service/model/policy/subscriptions.ts";
import { scanWake } from "../services/bus/src/service/model/policy/wake-scan.ts";
import { makeMailboxReader } from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import { servedCarrierBytes } from "../services/bus/src/service/modules/mailbox/model/policy/read-result.ts";
import { BusFixture, type JoinInput, layerBus } from "./bus-fixture.ts";
import { layerFluree } from "./fluree-fixture.ts";
import { freshLedger, insertRaw, retractRaw } from "./fluree-server.ts";
import { layerJsonl } from "./jsonl-ledger.ts";
import { takeMail } from "./mailbox-reader.ts";

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
const cwd = process.cwd();
const inbox = "fixture/mailbox";
const sender = "fixture/sender";
const owner = "session:owner";
const successor = "session:successor";
const publisher = "session:publisher";
const TIMEOUT = 60_000;

interface Hold {
  readonly reached: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  armed: boolean;
}

interface Probe {
  readonly reads?: Array<number>;
  readonly hold?: Hold;
  readonly holdAck?: Hold;
  uncertainAck?: "committed" | "never-sent";
  hiddenId?: string;
}

type Store = Layer.Layer<Ledger | QueryGateway, unknown, never>;

/** Separate Bus instances have separate installations and local cursor roots, but one ledger. */
const machine = (store: Store, _root: string, installation: string, probe: Probe = {}) => {
  const observed = Layer.effect(Ledger)(
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      const beforePresence = (message: Message) =>
        Effect.gen(function* () {
          const hold = probe.hold;
          if (
            hold?.armed === true &&
            message.from === inbox &&
            message.presence?.session === successor
          ) {
            hold.armed = false;
            yield* Deferred.succeed(hold.reached, undefined);
            yield* Deferred.await(hold.release);
          }
        });
      return Ledger.of({
        ...ledger,
        admit: (entry, basis) =>
          beforePresence(entry).pipe(Effect.andThen(ledger.admit(entry, basis))),
        admitWithStart: (entry, start, basis) =>
          beforePresence(entry).pipe(Effect.andThen(ledger.admitWithStart(entry, start, basis))),
        appendMailboxAck: (record, basis) =>
          Effect.gen(function* () {
            const hold = probe.holdAck;
            if (hold?.armed === true && record.address === inbox) {
              hold.armed = false;
              yield* Deferred.succeed(hold.reached, undefined);
              yield* Deferred.await(hold.release);
            }
            const uncertain = probe.uncertainAck;
            delete probe.uncertainAck;
            if (uncertain === "never-sent") return { status: "UNKNOWN" as const };
            const outcome = yield* ledger.appendMailboxAck(record, basis);
            return uncertain === "committed" ? { status: "UNKNOWN" as const } : outcome;
          }),
        mailboxEvidenceAt: (from, cut) =>
          Effect.sync(() => probe.reads?.push(from)).pipe(
            Effect.andThen(ledger.mailboxEvidenceAt(from, cut)),
            Effect.map(({ raw, typed }) => ({
              raw: {
                ...raw,
                entries: raw.entries.filter((entry) => entry.message.id !== probe.hiddenId),
              },
              typed,
            }))
          ),
      });
    })
  ).pipe(Layer.provideMerge(store));
  return ManagedRuntime.make(
    layerBus(installation).pipe(Layer.provideMerge(observed), Layer.provide(platform))
  );
};
type Machine = ReturnType<typeof machine>;

const mailbox = async (runtime: Machine) => {
  const state = await runtime.runPromise(
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      return yield* ledger.mailboxAt(inbox, (yield* ledger.presenceAt()).cut);
    })
  );
  if (state.status !== "FOUND") throw new Error("The fixture mailbox has no position.");
  return state;
};

const head = (runtime: Machine) =>
  runtime.runPromise(Effect.flatMap(Ledger, (ledger) => ledger.end));

const joinSender = (runtime: Machine) =>
  runtime.runPromise(
    Effect.flatMap(BusFixture, (bus) =>
      bus.join({ address: sender, runtime: "other", session: publisher, cwd })
    )
  );

const joinInbox = (runtime: Machine, topics: ReadonlyArray<string> = []) =>
  runtime.runPromise(
    Effect.flatMap(BusFixture, (bus) =>
      bus.join({ address: inbox, runtime: "other", session: owner, cwd, topics })
    )
  );

const send = (runtime: Machine, to: string, body: string) =>
  runtime.runPromise(
    Effect.flatMap(BusFixture, (bus) =>
      bus.publish({ from: sender, session: publisher, to: [to], body })
    )
  );

const take = (runtime: Machine, session = owner, limit?: number) =>
  runtime.runPromise(Effect.flatMap(BusFixture, (bus) => takeMail(bus, inbox, session, limit)));

test(
  "a bounded mailbox reads past a proved large registration but not an unwitnessed carrier",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-registration-window-"));
    const config = await freshLedger("registration-window");
    const requestSummary = makeRequestSummary(0, () => 0);
    if (!requestSummary) throw new Error("Missing test request counters");
    const witnessCount = () =>
      requestSummary
        .snapshot()
        .requests.filter((row) => row.operation === "presence_witness")
        .reduce((n, row) => n + row.started, 0);
    const store = layerFluree(config, { mailboxHistoryBytes: 8192, requestSummary }).pipe(
      Layer.provide(platform)
    );
    const a = machine(store, root, "installation-a");
    try {
      await joinInbox(a);
      await joinSender(a);
      const position = (await mailbox(a)).position;
      await send(a, inbox, "before registration");
      await a.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.join({
            address: "fixture/large",
            session: "large-owner",
            runtime: "other",
            cwd,
            topics: ["x".repeat(12_000)],
          })
        )
      );
      await send(a, inbox, "after registration");
      const cold = await a.runPromise(
        Effect.gen(function* () {
          const ledger = yield* Ledger;
          expect(ledger.mailboxAdvanceAt).toBeUndefined();
          const { cut, entries } = yield* ledger.presenceAt();
          const subscriber = latestPresences(entries).get(inbox);
          if (!subscriber) throw new Error("Missing joined inbox");
          const before = witnessCount();
          const warm = yield* ledger.readAt(position, cut);
          expect(warm.borrowedPresence).toBe(true);
          const scan = yield* scanWake(ledger, { from: position, cut, subscriber });
          expect(scan.upper).toBeUndefined();
          expect(scan.routes).toHaveLength(2);
          expect(witnessCount()).toBe(before);
          const copy = { ...cut };
          expect(ledger.nativeCommitFor?.(copy)).toBeUndefined();
          const cold = yield* ledger.readAt(position, copy);
          expect(witnessCount()).toBe(before + 1);
          expect(cold).toEqual(warm);
          return cold;
        })
      );
      expect(
        cold.entries.some(({ message }) => message.presence?.topics[0]?.length === 12_000)
      ).toBe(true);
      expect((await take(a)).map(({ body }) => body)).toEqual([
        "before registration",
        "after registration",
      ]);
      const acknowledged = await mailbox(a);

      const unknown = new Message({
        id: Bun.randomUUIDv7(),
        ts: new Date().toISOString(),
        from: "fixture/unknown",
        to: ["*"],
        body: "joined",
        kind: "presence",
        presence: new Presence({
          runtime: "other",
          status: "joined",
          topics: ["y".repeat(12_000)],
        }),
      });
      await insertRaw(config, {
        "@context": { bus: "https://rawr.ai/ns/agent-bus#" },
        "@id": `urn:agent-bus:message:${unknown.id}`,
        "bus:json": Schema.encodeSync(MessageJson)(unknown),
      });
      await send(a, inbox, "beyond unproved registration");
      await expect(take(a)).rejects.toThrow("exceeded 8192 bytes");
      expect(await mailbox(a)).toEqual(acknowledged);
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "a wide carrier response falls back to mailbox-relative windows and replays the exact receipt",
  async () => {
    const config = await freshLedger("registration-wide-window");
    const root = mkdtempSync(join(tmpdir(), "agent-bus-registration-wide-window-"));
    const carrierRanges: Array<readonly [string, string]> = [];
    const batchRanges: Array<readonly [string, string]> = [];
    const historyRequest = Schema.decodeUnknownOption(
      Schema.Struct({
        from: Schema.String,
        to: Schema.String,
        select: Schema.Array(Schema.String),
        values: Schema.optionalKey(Schema.Unknown),
      })
    );
    const observeHistory = Layer.effect(
      HttpClient.HttpClient,
      Effect.map(HttpClient.HttpClient, (client) =>
        HttpClient.mapRequest(client, (request) => {
          if (request.url.endsWith("/query") && request.body._tag === "Uint8Array") {
            const payload = new TextDecoder().decode(request.body.body);
            const query = historyRequest(JSON.parse(payload));
            if (Option.isSome(query) && query.value.values === undefined) {
              const { from, to, select } = query.value;
              if (select.join() === "?m,?json,?t") carrierRanges.push([from, to]);
              if (
                select.join() === "?m,?p,?value,?t,?op,?datatype" &&
                payload.includes("#Message>")
              )
                batchRanges.push([from, to]);
            }
          }
          return request;
        })
      )
    ).pipe(Layer.provideMerge(platform));
    const store = layerFluree(config, { unfilteredHistory: true, mailboxHistoryBytes: 8192 }).pipe(
      Layer.provide(observeHistory)
    );
    const a = machine(store, root, "installation-a");
    try {
      await joinSender(a);
      await joinInbox(a);
      const { position } = await mailbox(a);
      // Each mail fits its window. Together they exceed the budget even after borrowing the presence.
      const before = "before registration ".repeat(230);
      const after = "after registration ".repeat(240);
      await send(a, inbox, before);
      for (let t = (await head(a)) + 1; t < position + 500; t++) {
        await insertRaw(config, { "@id": `urn:fixture:gap:${t}`, "urn:fixture:step": t });
      }
      await a.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.join({
            address: "fixture/large",
            session: "large-owner",
            runtime: "other",
            cwd,
            topics: ["x".repeat(12_000)],
          })
        )
      );
      expect(await head(a)).toBe(position + 500);
      await send(a, inbox, after);
      const through = position + 501;
      expect(await head(a)).toBe(through);

      carrierRanges.length = 0;
      batchRanges.length = 0;
      const readId = Bun.randomUUIDv7();
      const operation = Effect.flatMap(BusFixture, (bus) =>
        makeMailboxReader(bus.mailbox).read({ address: inbox, session: owner, readId })
      );
      const first = await a.runPromise(operation);
      const at = (t: number) => `${config.ledger}@t:${t}`;
      expect(batchRanges).toEqual([[at(position + 1), at(through)]]);
      expect(carrierRanges).toEqual([
        [at(position + 1), at(through)],
        [at(position + 1), at(position + 500)],
        [at(through), at(through)],
      ]);
      expect(first.messages.map(({ body }) => body)).toEqual([before, after]);
      expect(first.receipt).toEqual({ readId, from: position, through, replayed: false });
      const acknowledged = await mailbox(a);
      expect(acknowledged.position).toBe(through);

      // A fresh process can replay the same receipt from a successful wider response.
      const restarted = machine(
        layerFluree(config, { unfilteredHistory: true }).pipe(Layer.provide(observeHistory)),
        root,
        "installation-a"
      );
      try {
        carrierRanges.length = 0;
        batchRanges.length = 0;
        const replay = await restarted.runPromise(operation);
        expect(batchRanges).toEqual([[at(position + 1), at(through)]]);
        expect(carrierRanges).toEqual([]);
        expect(replay.messages).toEqual(first.messages);
        expect(replay.receipt).toEqual({ readId, from: position, through, replayed: true });
        expect(await mailbox(restarted)).toEqual(acknowledged);
      } finally {
        await restarted.dispose();
      }
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "a later singleton presence cannot hide two carriers asserted in one commit",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-registration-duplicate-"));
    const config = await freshLedger("registration-duplicate");
    const store = layerFluree(config, { mailboxHistoryBytes: 8192 }).pipe(Layer.provide(platform));
    const a = machine(store, root, "installation-a");
    try {
      await joinInbox(a);
      await joinSender(a);
      const before = await mailbox(a);
      const entry = new Message({
        id: Bun.randomUUIDv7(),
        ts: new Date().toISOString(),
        from: "fixture/double",
        to: ["*"],
        body: "joined",
        kind: "presence",
        presence: new Presence({
          runtime: "other",
          status: "joined",
          topics: ["p".repeat(12_000)],
        }),
      });
      const carrier = Schema.encodeSync(MessageJson)(entry);
      const node = toNode(entry, carrier);
      const extra = "not a carrier";
      await insertRaw(config, { ...node, "bus:json": [carrier, extra] });
      await retractRaw(config, node["@context"], { "@id": node["@id"], "bus:json": extra });
      expect(
        (await a.runPromise(Effect.flatMap(Ledger, (ledger) => ledger.presenceAt()))).entries.some(
          (presence) => presence.id === entry.id
        )
      ).toBe(true);
      await send(a, inbox, "must remain unread");
      await expect(take(a)).rejects.toThrow("exceeded 8192 bytes");
      expect(await mailbox(a)).toEqual(before);
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "a cross-installation takeover inherits an acknowledgement that wins during the join",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-runtime-"));
    const store = layerJsonl(join(root, "ledger.jsonl")).pipe(Layer.provide(platform));
    const hold = await Effect.runPromise(
      Effect.gen(function* () {
        return {
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          armed: true,
        };
      })
    );
    const a = machine(store, root, "installation-a");
    const b = machine(store, root, "installation-b", { hold });
    let joining: Promise<unknown> | undefined;
    try {
      await joinSender(a);
      await joinInbox(a);
      await send(a, inbox, "first");
      await send(a, inbox, "second");
      const peers = await a.runPromise(Effect.flatMap(BusFixture, (bus) => bus.peers));
      const oldJoin = peers.find((peer) => peer.address === inbox)?.joinId;
      if (oldJoin === undefined) throw new Error("The original holding was not observed.");

      joining = b.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.join({
            address: inbox,
            runtime: "other",
            session: successor,
            takeover: oldJoin,
            cwd,
          })
        )
      );
      await Promise.race([
        Effect.runPromise(Deferred.await(hold.reached).pipe(Effect.timeout("10 seconds"))),
        joining.then(() => {
          throw new Error("The takeover did not reach the held admission.");
        }),
      ]);
      expect((await take(a, owner, 1)).map((message) => message.body)).toEqual(["first"]);
      const afterAck = await mailbox(a);
      const firstReceipt = afterAck.current.record;
      expect(firstReceipt?.kind).toBe("ack");
      await Effect.runPromise(Deferred.succeed(hold.release, undefined));
      const joined = await joining;
      expect(joined).toMatchObject({ cursor: afterAck.position });
      const afterJoin = await mailbox(b);
      expect(afterJoin.position).toBe(afterAck.position);
      expect(afterJoin.current).toEqual(afterAck.current);

      const rejected = await a.runPromise(
        Effect.flatMap(BusFixture, (bus) => Effect.flip(takeMail(bus, inbox, owner)))
      );
      expect(rejected._tag).toBe("NotOwner");
      expect((await mailbox(b)).current).toEqual(afterAck.current);
      expect((await take(b, successor)).map((message) => message.body)).toEqual(["second"]);
    } finally {
      await Effect.runPromise(Deferred.succeed(hold.release, undefined));
      await joining?.catch(() => undefined);
      await Promise.all([a.dispose(), b.dispose()]);
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "a takeover settling first refuses the old run's in-flight acknowledgement",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-stale-"));
    const store = layerJsonl(join(root, "ledger.jsonl")).pipe(Layer.provide(platform));
    const hold = await Effect.runPromise(
      Effect.gen(function* () {
        return {
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          armed: true,
        };
      })
    );
    const a = machine(store, root, "installation-a", { holdAck: hold });
    const b = machine(store, root, "installation-b");
    let reading: Promise<unknown> | undefined;
    try {
      await joinSender(a);
      await joinInbox(a);
      const sent = await send(a, inbox, "still unread after takeover");
      const before = await mailbox(a);
      const oldJoin = before.current.record.operation;
      if (oldJoin === undefined) throw new Error("Missing fixture start.");
      const response = take(a);
      reading = response.catch(() => undefined);
      await Promise.race([
        Effect.runPromise(Deferred.await(hold.reached).pipe(Effect.timeout("10 seconds"))),
        response.then(() => {
          throw new Error("The read did not reach the held acknowledgement.");
        }),
      ]);
      const joined = await b.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.join({ address: inbox, runtime: "other", session: successor, takeover: oldJoin, cwd })
        )
      );
      expect(joined.cursor).toBe(before.position);
      const admissionHead = await head(b);
      await Effect.runPromise(Deferred.succeed(hold.release, undefined));
      await expect(response).rejects.toThrow("nothing was acknowledged");
      expect(await head(b)).toBe(admissionHead);
      expect((await mailbox(b)).current).toEqual(before.current);
      const served = await take(b, successor);
      expect(served.map(({ id }) => id)).toEqual([sent.message.id]);
      const after = await mailbox(b);
      expect(after.position).toBe(admissionHead);
      expect(after.current.record).toMatchObject({
        kind: "ack",
        from: before.position,
        through: admissionHead,
        servedDigest: mailboxServedDigest([sent.message.id]),
        carrierBytes: servedCarrierBytes(served, before.position, admissionHead),
      });
    } finally {
      await Effect.runPromise(Deferred.succeed(hold.release, undefined));
      await reading;
      await Promise.all([a.dispose(), b.dispose()]);
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test.each(["committed", "never-sent"] as const)(
  "an unconfirmed %s read is reported acknowledged only once its id reads back",
  async (fault) => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-unknown-"));
    const store = layerJsonl(join(root, "ledger.jsonl")).pipe(Layer.provide(platform));
    const probe: Probe = {};
    const a = machine(store, root, "installation-a", probe);
    try {
      await joinSender(a);
      await joinInbox(a);
      const sent = await send(a, inbox, "uncertain to the caller");
      const before = await mailbox(a);
      const through = await head(a);
      probe.uncertainAck = fault;
      const reading = take(a);
      if (fault === "committed")
        expect((await reading).map(({ id }) => id)).toEqual([sent.message.id]);
      else await expect(reading).rejects.toThrow("may have committed");
      const observed = await mailbox(a);
      if (fault === "committed") {
        expect(observed.position).toBe(through);
        expect(observed.current.record).toMatchObject({
          through,
          servedDigest: mailboxServedDigest([sent.message.id]),
        });
        expect(await take(a)).toEqual([]);
      } else {
        expect(await head(a)).toBe(through);
        expect(observed.current).toEqual(before.current);
        expect((await take(a)).map(({ id }) => id)).toEqual([sent.message.id]);
      }
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "a rejoin after leave inherits across installations; a different owner starts at the present",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-rejoin-"));
    const store = layerJsonl(join(root, "ledger.jsonl")).pipe(Layer.provide(platform));
    const a = machine(store, root, "installation-a");
    const b = machine(store, root, "installation-b");
    try {
      await joinSender(a);
      await joinInbox(a);
      const initialPeers = await a.runPromise(Effect.flatMap(BusFixture, (bus) => bus.peers));
      const initial = initialPeers.find((peer) => peer.address === inbox);
      if (initial === undefined) throw new Error("The original holding was not observed.");
      await send(a, inbox, "before leave");
      expect((await take(a)).map((message) => message.body)).toEqual(["before leave"]);
      const beforeLeave = await mailbox(a);
      await a.runPromise(Effect.flatMap(BusFixture, (bus) => bus.leave(inbox, owner)));
      await send(a, inbox, "while left");

      const rejoined = await joinInbox(b);
      expect(rejoined.cursor).toBe(beforeLeave.position);
      const nextPeers = await b.runPromise(Effect.flatMap(BusFixture, (bus) => bus.peers));
      const next = nextPeers.find((peer) => peer.address === inbox);
      if (next === undefined) throw new Error("The rejoined holding was not observed.");
      expect(runOf(next)).not.toBe(runOf(initial));
      const rejected = await a.runPromise(
        Effect.flatMap(BusFixture, (bus) => Effect.flip(takeMail(bus, inbox, owner)))
      );
      expect(rejected._tag).toBe("NotJoined");
      expect((await mailbox(b)).current).toEqual(beforeLeave.current);
      expect((await take(b)).map((message) => message.body)).toEqual(["while left"]);

      await b.runPromise(Effect.flatMap(BusFixture, (bus) => bus.leave(inbox, owner)));
      await send(a, inbox, "before new owner");
      const decisionHead = await head(a);
      const newOwner = "session:new-owner";
      const joined = await a.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.join({ address: inbox, runtime: "other", session: newOwner, cwd })
        )
      );
      expect(joined.cursor).toBe(decisionHead);
      expect(await take(a, newOwner)).toEqual([]);
    } finally {
      await Promise.all([a.dispose(), b.dispose()]);
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "an unresolved import survives ordinary join, replay and a would-be successor's restart",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-unresolved-"));
    const file = join(root, "ledger.jsonl");
    const store = layerJsonl(file).pipe(Layer.provide(platform));
    const a = machine(store, root, "installation-a");
    try {
      await joinSender(a);
      const oldJoin = Bun.randomUUIDv7();
      await a.runPromise(
        Effect.gen(function* () {
          const ledger = yield* Ledger;
          yield* ledger.append(
            new Message({
              id: oldJoin,
              ts: new Date().toISOString(),
              from: inbox,
              to: ["*"],
              kind: "presence",
              body: "the previous file-based join",
              presence: new Presence({
                status: "joined",
                runtime: "other",
                session: owner,
                installation: "installation-a",
                topics: [],
              }),
            })
          );
        })
      );
      const unresolved = mailboxFactOf(
        {
          version: 1,
          kind: "unresolved",
          operation: Bun.randomUUIDv7(),
          address: inbox,
          reason: "conflict",
        },
        null
      );
      appendFileSync(
        file,
        `${JSON.stringify({ "@mailboxStart": encodeMailboxFact(unresolved), message: null })}\n`
      );
      await send(a, inbox, "position unknown for this older mail");
      const restartAt = await head(a);
      const joinAs = (input: Partial<JoinInput>) =>
        a.runPromise(
          Effect.flatMap(BusFixture, (bus) =>
            bus.join({ address: inbox, runtime: "other", session: owner, cwd, ...input })
          )
        );
      for (const input of [
        {},
        { replay: true },
        { session: successor, takeover: oldJoin, restartPosition: true },
      ]) {
        await expect(joinAs(input)).rejects.toThrow("unresolved (conflict)");
      }
      await expect(take(a)).rejects.toThrow("unresolved (conflict)");
      expect(await head(a)).toBe(restartAt);
      const restarted = await joinAs({ restartPosition: true });
      expect(restarted.cursor).toBe(restartAt);
      const resolved = await mailbox(a);
      expect(resolved.current.record).toMatchObject({
        kind: "start",
        origin: "restart",
        position: restartAt,
      });
      expect(resolved.current.record.operation).not.toBe(oldJoin);
      expect(await take(a)).toEqual([]);
      const next = await send(a, inbox, "mail after deliberate restart");
      expect((await take(a)).map(({ id }) => id)).toEqual([next.message.id]);
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "a head behind the in-memory scan invalidates the hint even without an incarnation change",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-restore-"));
    const file = join(root, "ledger.jsonl");
    const store = layerJsonl(file).pipe(Layer.provide(platform));
    const reads: Array<number> = [];
    const a = machine(store, root, "installation-a", { reads });
    try {
      await joinSender(a);
      await joinInbox(a);
      await send(a, inbox, "acknowledged before the retained cut");
      await take(a);
      const durable = await mailbox(a);
      const retainedHead = await head(a);
      await send(a, "fixture/elsewhere", "x".repeat(4096));
      const scannedThrough = await head(a);
      expect(await take(a)).toEqual([]);
      expect(await take(a)).toEqual([]);
      expect(reads.at(-1)).toBe(scannedThrough);
      // Disposable ledger restore: the retained position remains valid but the scanned tail is gone.
      truncateSync(file, retainedHead);
      const replacement = await send(a, inbox, "new mail after the retained cut");
      expect(await head(a)).toBeLessThan(scannedThrough);
      expect((await take(a)).map(({ id }) => id)).toEqual([replacement.message.id]);
      expect(reads.at(-1)).toBe(durable.position);
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "empty scans write nothing and a topic change, replay or takeover invalidates their hint",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-hint-"));
    const reads: Array<number> = [];
    const store = layerJsonl(join(root, "ledger.jsonl")).pipe(Layer.provide(platform));
    const a = machine(store, root, "installation-a", { reads });
    try {
      await joinSender(a);
      await joinInbox(a, ["alpha"]);
      await send(a, inbox, "acknowledged");
      expect((await take(a)).map((message) => message.body)).toEqual(["acknowledged"]);
      const acknowledged = await mailbox(a);
      expect(acknowledged.current.record.kind).toBe("ack");
      const settledHead = await head(a);
      let nudges = 0;
      await a.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.deliver(inbox, () =>
            Effect.sync(() => {
              nudges += 1;
            })
          )
        )
      );
      expect(nudges).toBe(0);
      expect(
        await a.runPromise(
          Effect.flatMap(BusFixture, (bus) =>
            Effect.map(
              makeMailboxReader(bus.mailbox).wait({
                address: inbox,
                session: owner,
                timeoutSeconds: 0,
              }),
              ({ messages }) => messages
            )
          )
        )
      ).toEqual([]);
      expect(await head(a)).toBe(settledHead);
      expect((await mailbox(a)).current).toEqual(acknowledged.current);

      await send(a, "#beta", "previously skipped");
      const beforeEmpty = await head(a);
      expect(await take(a)).toEqual([]);
      expect(await head(a)).toBe(beforeEmpty);
      expect((await mailbox(a)).current).toEqual(acknowledged.current);

      await send(a, "#gamma", "also unrelated");
      const afterUnrelated = await head(a);
      const priorReads = reads.length;
      expect(await take(a)).toEqual([]);
      expect(reads.slice(priorReads).length).toBeGreaterThan(0);
      expect(reads[priorReads]).toBe(beforeEmpty);
      expect(await head(a)).toBe(afterUnrelated);
      expect((await mailbox(a)).current).toEqual(acknowledged.current);

      await joinInbox(a, ["beta"]);
      expect((await take(a)).map((message) => message.body)).toEqual(["previously skipped"]);
      expect(await take(a)).toEqual([]);
      const beforeReplay = await head(a);
      expect(await take(a)).toEqual([]);
      expect(reads.at(-1)).toBe(beforeReplay);
      await a.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.join({ address: inbox, runtime: "other", session: owner, cwd, replay: true })
        )
      );
      expect((await take(a)).map((message) => message.body)).toEqual([
        "acknowledged",
        "previously skipped",
      ]);
      expect(reads.at(-1)).toBe(0);

      // Exercise a live hint in the same Bus, with no topic change to invalidate it.
      const inherited = await mailbox(a);
      expect(await take(a)).toEqual([]);
      const beforeTakeover = await head(a);
      expect(await take(a)).toEqual([]);
      expect(reads.at(-1)).toBe(beforeTakeover);
      const current = (await a.runPromise(Effect.flatMap(BusFixture, (bus) => bus.peers))).find(
        ({ address }) => address === inbox
      );
      if (current === undefined) throw new Error("Missing replay holding.");
      const takeover = await a.runPromise(
        Effect.flatMap(BusFixture, (bus) =>
          bus.join({
            address: inbox,
            runtime: "other",
            session: successor,
            takeover: current.joinId,
            topics: ["beta"],
            cwd,
          })
        )
      );
      expect(takeover.cursor).toBe(inherited.position);
      expect(await take(a, successor)).toEqual([]);
      expect(reads.at(-1)).toBe(inherited.position);
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

test(
  "a failed completeness check does not hide a candidate on the next scan",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-omission-"));
    const probe: Probe = {};
    const store = layerJsonl(join(root, "ledger.jsonl")).pipe(Layer.provide(platform));
    const a = machine(store, root, "installation-a", probe);
    try {
      await joinSender(a);
      await joinInbox(a);
      const posted = await send(a, inbox, "temporarily omitted");
      if (!("message" in posted)) throw new Error("The fixture send was not admitted.");
      probe.hiddenId = posted.message.id;
      const before = await mailbox(a);
      const beforeHead = await head(a);
      const error = await a.runPromise(
        Effect.flatMap(BusFixture, (bus) => Effect.flip(takeMail(bus, inbox, owner)))
      );
      expect(["LedgerError", "InvalidQuery"]).toContain(error._tag);
      expect((await mailbox(a)).current).toEqual(before.current);
      expect(await head(a)).toBe(beforeHead);
      delete probe.hiddenId;
      expect((await take(a)).map((message) => message.body)).toEqual(["temporarily omitted"]);
    } finally {
      await a.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
  TIMEOUT
);

for (const sibling of ["type only", "type with routes", "carrier only"] as const) {
  test(
    `an incomplete sibling (${sibling}) prevents delivery of the whole commit`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "agent-bus-mailbox-damage-"));
      const config = await freshLedger("mailbox-runtime-damage");
      const store = layerFluree(config, { unfilteredHistory: sibling !== "type only" }).pipe(
        Layer.provide(platform)
      );
      const a = machine(store, root, "installation-a");
      try {
        await joinInbox(a);
        const before = await mailbox(a);
        const valid = new Message({
          id: Bun.randomUUIDv7(),
          ts: new Date().toISOString(),
          from: sender,
          to: [inbox],
          kind: "message",
          body: "valid same-commit message",
          origin: new Origin({ host: "fixture" }),
        });
        const encoded = Schema.encodeSync(MessageJson)(valid);
        const node = toNode(valid, encoded);
        const { "@context": context, ...ordinary } = node;
        const other = new Message({ ...valid, id: Bun.randomUUIDv7(), body: "incomplete sibling" });
        const incomplete = {
          "@id": "urn:agent-bus:message:" + other.id,
          ...(sibling === "carrier only"
            ? { "bus:json": Schema.encodeSync(MessageJson)(other) }
            : { "@type": "bus:Message" }),
          ...(sibling === "type with routes" ? { "bus:id": other.id, "bus:to": [inbox] } : {}),
        };
        await insertRaw(config, { "@context": context, "@graph": [ordinary, incomplete] });
        const beforeRead = await head(a);
        const refusal = await a.runPromise(
          Effect.flatMap(BusFixture, (bus) =>
            Effect.flip(
              makeMailboxReader(bus.mailbox).attention({ address: inbox, session: owner })
            )
          )
        );
        expect(refusal._tag).toBe("LedgerError");
        expect((await mailbox(a)).current).toEqual(before.current);
        expect(await head(a)).toBe(beforeRead);
        for (const limit of [1, undefined]) {
          const error = await a.runPromise(
            Effect.flatMap(BusFixture, (bus) => Effect.flip(takeMail(bus, inbox, owner, limit)))
          );
          expect(["LedgerError", "InvalidQuery"]).toContain(error._tag);
          expect((await mailbox(a)).current).toEqual(before.current);
          expect(await head(a)).toBe(beforeRead);
        }
      } finally {
        await a.dispose();
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT
  );
}
