import { expect, test } from "bun:test";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Bus from "../src/Bus.ts";
import { Message, MessageJson } from "../src/domain.ts";
import { layerFluree, toNode } from "../src/Fluree.ts";
import { Ledger, messageIri } from "../src/Ledger.ts";
import type { Pin } from "../src/Query.ts";
import { freshLedger, insertRaw } from "./fluree-server.ts";

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
const inbox = "codex/advance";
const session = "advance-thread";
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

test("native delivery extends a complete proof, then scans from the receipt when old routes may have changed", async () => {
  const config = await freshLedger("native-advance");
  const store = layerFluree(config, { unfilteredHistory: true }).pipe(Layer.provide(platform));
  const scans: Record<"carriers" | "candidates" | "routes", Array<Range>> = {
    carriers: [],
    candidates: [],
    routes: [],
  };
  const controlled = Layer.effect(
    Ledger,
    Effect.map(Ledger, (base) => {
      const routes = base.mailboxRouteSubjectsAt;
      if (routes === undefined) throw new Error("The fixture needs complete routing history.");
      // Fluree can read a real CID even when the current-tip response does not advertise it.
      const cids = new WeakMap<Pin, string>();
      return Ledger.of({
        ...base,
        presenceAt: (at) =>
          base.presenceAt(at).pipe(
            Effect.tap(({ cut }) =>
              Effect.map(base.sourceCommitAt(cut), (cid) => {
                cids.set(cut, cid);
              })
            )
          ),
        nativeCommitFor: (cut) => cids.get(cut),
        readAt: (from, cut) =>
          Effect.sync(() => scans.carriers.push([from, cut.head])).pipe(
            Effect.andThen(base.readAt(from, cut))
          ),
        mailboxCandidatesAt: (from, cut) =>
          Effect.sync(() => scans.candidates.push([from, cut.head])).pipe(
            Effect.andThen(base.mailboxCandidatesAt(from, cut))
          ),
        mailboxRouteSubjectsAt: (from, cut) =>
          Effect.sync(() => scans.routes.push([from, cut.head])).pipe(
            Effect.andThen(routes(from, cut))
          ),
      });
    })
  ).pipe(Layer.provideMerge(store));
  const runtime = ManagedRuntime.make(
    Bus.layer("advance-fixture").pipe(Layer.provideMerge(controlled), Layer.provide(platform))
  );
  const bus = <A, E>(fn: (service: Bus.Bus["Service"]) => Effect.Effect<A, E>) =>
    runtime.runPromise(Effect.flatMap(Bus.Bus, fn));
  const head = () => runtime.runPromise(Effect.flatMap(Ledger, (ledger) => ledger.end));
  const mailbox = () =>
    runtime.runPromise(
      Effect.gen(function* () {
        const ledger = yield* Ledger;
        const { cut } = yield* ledger.presenceAt();
        return yield* ledger.mailboxAt(inbox, cut);
      })
    );
  let nudges = 0;
  let idle = 0;
  const deliver = () =>
    bus((service) =>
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
      )
    );
  const expectScans = (ranges: Array<Range>, routes: Array<Range> = []) => {
    expect(scans.carriers.splice(0)).toEqual(ranges);
    expect(scans.candidates.splice(0)).toEqual(ranges);
    expect(scans.routes.splice(0)).toEqual(routes);
  };
  try {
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

    const ambient = fixtureId(10);
    const sibling = node(fixtureId(20), [siblingRecipient]);
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@graph": [node(ambient, [`#${topic}`]), sibling],
    });
    const originalGroup = await head();
    const boundary = position + 500;
    const seed = boundary + 1;
    for (let t = originalGroup + 1; t < seed; t++) {
      await insertRaw(config, { "@id": `urn:fixture:gap:${t}`, "urn:fixture:step": t });
    }
    const tail = fixtureId(25);
    await insertRaw(config, node(tail, [`#${topic}`]));
    expect(await head()).toBe(seed);
    expect(await deliver()).toBeUndefined();
    expect({ nudges, idle }).toEqual({ nudges: 0, idle: 0 });
    expectScans([[position, seed]]);

    const pierced = fixtureId(30);
    await insertRaw(config, node(pierced, [`#${topic}`], [inbox]));
    const next = seed + 1;
    expect(await deliver()).toEqual({
      eligible: [pierced],
      unread: [ambient, tail, pierced],
      cursor: position,
    });
    expectScans([[boundary, next]], [[seed, next]]);

    const second = fixtureId(40);
    await insertRaw(config, node(second, [`#${topic}`], [inbox]));
    const advanced = next + 1;
    const pending = {
      eligible: [pierced, second],
      unread: [ambient, tail, pierced, second],
      cursor: position,
    };
    expect(await deliver()).toEqual(pending);
    expectScans([[boundary, advanced]], [[next, advanced]]);
    expect(await deliver()).toEqual(pending);
    expectScans([]);

    // An untyped subject also counts. This one sorts below every proved subject.
    await insertRaw(config, {
      "@context": sibling["@context"],
      "@id": messageIri(fixtureId(0)),
      "bus:to": siblingRecipient,
    });
    const low = advanced + 1;
    expect(await deliver()).toEqual(pending);
    expectScans([[position, low]], [[advanced, low]]);

    const response = await fetch(
      `${config.url}/v1/fluree/update?ledger=${encodeURIComponent(config.ledger)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          "@context": sibling["@context"],
          delete: { "@id": sibling["@id"], "bus:to": siblingRecipient },
        }),
      }
    );
    await response.arrayBuffer();
    expect(response.ok).toBe(true);
    const damaged = low + 1;
    await expect(deliver()).rejects.toThrow(`The complete mailbox group at t=${originalGroup}`);
    expectScans([[position, damaged]], [[low, damaged]]);
    expect({ nudges, idle }).toEqual({ nudges: 4, idle: 0 });
    expect(await mailbox()).toEqual(start);
  } finally {
    await runtime.dispose();
  }
}, 30_000);
