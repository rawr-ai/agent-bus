import { expect, test } from "bun:test";
import { Message, MessageJson } from "@agent-bus/protocol/messages";
import { Ledger } from "@agent-bus/store/contract";
import { ownershipEra } from "@agent-bus/store/format";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  mailboxHistoryEvents,
  messageTypes,
} from "../services/bus/src/service/db/stores/mailbox-projections.ts";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import { messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import { type FileFlureeServer, startFileFlureeServer } from "./fluree-file-server.ts";
import { layerFluree } from "./fluree-fixture.ts";
import { flureeBin, insertRaw } from "./fluree-server.ts";

const threshold = 64 * 1024;
const fixture = (server: FileFlureeServer, label: string) => {
  const config = server.freshLedger(label);
  const api = `${config.url}/v1/fluree`;
  const name = encodeURIComponent(config.ledger);
  const headers = { authorization: `Bearer ${config.token}` };
  const index = async () => {
    const response = await fetch(`${api}/info/${name}`, { headers });
    if (!response.ok) throw new Error("Could not read the fixture index.");
    const info = Schema.decodeUnknownSync(
      Schema.Struct({ ledger: Schema.Struct({ "index-t": Schema.Int }) })
    )(await response.json());
    return info.ledger["index-t"];
  };
  const open = (unfilteredHistory = true) =>
    ManagedRuntime.make(
      layerFluree(config, { unfilteredHistory }).pipe(Layer.provide(FetchHttpClient.layer))
    );
  const context = {
    bus: "https://rawr.ai/ns/agent-bus#",
    xsd: "http://www.w3.org/2001/XMLSchema#",
  };
  const forceIndex = async (id: string, after: number) => {
    await insertRaw(config, {
      "@context": context,
      "@id": id,
      "bus:other": "x".repeat(2 * threshold),
    });
    for (let n = 0; n < 100 && (await index()) <= after; n++) await Bun.sleep(50);
    expect(await index()).toBeGreaterThan(after);
  };
  const remove = async (nodes: ReadonlyArray<unknown>) => {
    const response = await fetch(`${api}/update?ledger=${name}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ "@context": context, delete: nodes }),
    });
    await response.arrayBuffer();
    expect(response.ok).toBe(true);
  };
  return { api, config, context, headers, index, forceIndex, open, remove };
};

// The expected events come from the writes. Two predicate-bound history queries can
// agree on an empty answer even when the index contains both halves of a change.
test("a whole message removed in one index interval stays in history after reopen", async () => {
  if (!flureeBin) throw new Error("Missing Fluree executable.");
  const server = await startFileFlureeServer(flureeBin, threshold);
  try {
    const { api, config, context, headers, index, forceIndex, open, remove } = fixture(
      server,
      "vanished"
    );
    const messages = Array.from(
      { length: 8 },
      (_, i) =>
        new Message({
          id: Bun.randomUUIDv7(),
          ts: "2026-12-16T00:00:00.000Z",
          from: "other/source",
          to: [`claude/recipient-${i}`],
          kind: "message",
          body: `temporary-${i}`,
        })
    ).sort((a, b) => (a.id < b.id ? -1 : 1));
    const subjects = messages.map(({ id }) => messageIri(id));
    const nodes = messages.map((m) => toNode(m, Schema.encodeSync(MessageJson)(m)));
    const writer = open();
    const prepare = async () => {
      const ledger = await writer.runPromise(Ledger);
      const pin = () => writer.runPromise(Effect.map(ledger.presenceAt(), (r) => r.cut));
      // A fresh build and an incremental update can place history differently.
      // Seed a surviving predicate before any of the messages exist.
      await forceIndex("urn:earlier", (await pin()).head);
      const before = await pin();
      expect(await index()).toBe(before.head);
      await insertRaw(config, { "@context": context, "@graph": nodes });
      const added = await pin();
      await remove(nodes);
      const removed = await pin();
      expect([added.head, removed.head]).toEqual([before.head + 1, before.head + 2]);
      expect(await index()).toBeLessThan(added.head);
      return {
        before,
        added,
        removed,
        cid: await writer.runPromise(ledger.sourceCommitAt(removed)),
      };
    };
    const { before, added, removed, cid } = await prepare().finally(() => writer.dispose());
    const check = async () => {
      const runtime = open();
      const split = open(false);
      try {
        const ledger = await runtime.runPromise(Ledger);
        const advance = ledger.mailboxAdvanceAt;
        if (!advance || !ledger.recentRecipients) throw new Error("Missing native history.");
        expect(await runtime.runPromise(ledger.sourceCommitAt(removed))).toBe(cid);
        // The standalone type query also runs after a capacity fallback and
        // in longer scans. A bare damaged candidate does not expose its sign.
        const changes = async (projection: typeof messageTypes | typeof mailboxHistoryEvents) => {
          const response = await fetch(`${api}/query`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({
              "@context": context,
              from: `${config.ledger}@t:${added.head}`,
              to: `${config.ledger}@t:${removed.head}`,
              ...projection,
            }),
          });
          expect(response.ok).toBe(true);
          return response.json();
        };
        const events = Schema.decodeUnknownSync(
          Schema.Array(Schema.Tuple([Schema.String, Schema.Int, Schema.Boolean]))
        )(await changes(messageTypes));
        const expectedTypes = subjects.flatMap((subject) => [
          [subject, added.head, true],
          [subject, removed.head, false],
        ]);
        const key = (row: ReadonlyArray<unknown>) => JSON.stringify(row);
        expect(events.map(key).sort()).toEqual(expectedTypes.map(key).sort());
        // Exercise the long reader's query directly over the same index interval.
        const history = Schema.decodeUnknownSync(Schema.Array(Schema.Array(Schema.Unknown)))(
          await changes(mailboxHistoryEvents)
        );
        const expectedEvents = nodes.flatMap((node) =>
          [
            ["http://www.w3.org/1999/02/22-rdf-syntax-ns#type", "bus:Message", "@id"],
            ["bus:id", node["bus:id"], "xsd:string"],
            ["bus:from", node["bus:from"], "xsd:string"],
            ["bus:to", node["bus:to"][0], "xsd:string"],
            ["bus:json", node["bus:json"], "xsd:string"],
          ].flatMap(([p, value, datatype]) => [
            [node["@id"], p, value, added.head, true, datatype],
            [node["@id"], p, value, removed.head, false, datatype],
          ])
        );
        expect(history.map(key).sort()).toEqual(expectedEvents.map(key).sort());
        // The two witnesses must survive separately, even though a single scan deduplicates subjects.
        for (const [from, cut] of [
          [before, added],
          [added, removed],
        ] as const) {
          const changed: string[] = [];
          const result = await runtime.runPromise(
            advance(from.head, from.head, cut, (observed) => {
              changed.push(...observed);
              return false;
            })
          );
          expect(changed.sort()).toEqual(subjects);
          expect(result._tag).toBe("Rebuild");
        }
        // Losing every routing value would still produce the damaged pairs below.
        // A read ending before the retraction must recover each original route.
        const { raw: addedCarriers, typed: original } = await runtime.runPromise(
          ledger.mailboxEvidenceAt(before.head, added)
        );
        expect(original).toHaveLength(messages.length);
        expect(original).toEqual(
          expect.arrayContaining(
            messages.map(({ id, from, to }) => ({
              subject: messageIri(id),
              end: added.head,
              routing: { id, from, to },
            }))
          )
        );
        const { raw: removedCarriers, typed: candidates } = await runtime.runPromise(
          ledger.mailboxEvidenceAt(before.head, removed)
        );
        const expected = subjects.flatMap((subject) => [
          { subject, end: added.head },
          { subject, end: removed.head },
        ]);
        expect(candidates).toHaveLength(expected.length);
        expect(candidates).toEqual(expect.arrayContaining(expected));
        expect(removedCarriers.entries).toEqual(
          messages.map((message) => ({ message, subject: messageIri(message.id), end: added.head }))
        );
        expect(removedCarriers.next).toBe(removed.head);
        expect(addedCarriers).toEqual({ ...removedCarriers, next: added.head });
        const restricted = await split.runPromise(Ledger);
        for (const [cut, raw, typed] of [
          [added, addedCarriers, original],
          [removed, removedCarriers, candidates],
        ] as const) {
          const other = await split.runPromise(restricted.mailboxEvidenceAt(before.head, cut));
          expect(other.raw).toEqual(raw);
          expect(other.typed).toHaveLength(typed.length);
          expect(other.typed).toEqual(expect.arrayContaining([...typed]));
        }
        const plain = await runtime.runPromise(ledger.read(before.head));
        expect(plain.entries.map(({ message }) => message.id).sort()).toEqual(
          messages.map((m) => m.id)
        );
        const hints = await runtime.runPromise(ledger.recentRecipients);
        expect(hints.slice().sort()).toEqual(messages.flatMap((m) => m.to).sort());
      } finally {
        await Promise.all([runtime.dispose(), split.dispose()]);
      }
    };
    await check();
    await forceIndex("urn:surviving", removed.head);
    await check();
    await server.restart(flureeBin);
    await check();
  } finally {
    await server.stop();
  }
}, 30_000);

test("a transient ownership marker still blocks a write after indexing and reopen", async () => {
  if (!flureeBin) throw new Error("Missing Fluree executable.");
  const server = await startFileFlureeServer(flureeBin, threshold);
  try {
    const { api, config, context, headers, index, forceIndex, open, remove } = fixture(
      server,
      "ownership"
    );
    const other = {
      ...ownershipEra,
      "bus:presenceEra": { "@value": "competing", "@type": "xsd:string" },
    };
    const prepare = async () => {
      const writer = open();
      try {
        const ledger = await writer.runPromise(Ledger);
        const pin = () => writer.runPromise(Effect.map(ledger.presenceAt(), (r) => r.cut));
        await forceIndex("urn:seed", (await pin()).head);
        const before = await pin();
        expect(await index()).toBe(before.head);
        await insertRaw(config, { "@context": context, ...other });
        await remove([other]);
        const removed = await pin();
        expect(removed.head).toBe(before.head + 2);
        expect(await index()).toBe(before.head);
        return { before, removed, cid: await writer.runPromise(ledger.sourceCommitAt(removed)) };
      } finally {
        await writer.dispose();
      }
    };
    const { before, removed, cid } = await prepare();
    const subject = ownershipEra["@id"];
    const request = async (query: object) => {
      const response = await fetch(`${api}/query`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ "@context": context, ...query }),
      });
      expect(response.ok).toBe(true);
      return response.json();
    };
    const check = async () => {
      // The marker in force looks valid. Only the intervening history rules out a write.
      const end = `${config.ledger}@t:${removed.head}`;
      const value = { "@value": "?value", "@t": "?t" };
      const active = await request({
        from: end,
        select: ["?value", "?t"],
        where: { "@id": subject, "bus:presenceEra": value },
      });
      const changes = await request({
        from: `${config.ledger}@t:${before.head + 1}`,
        to: end,
        select: ["?value", "?t", "?op"],
        where: { "@id": subject, "bus:presenceEra": { ...value, "@op": "?op" } },
      });
      for (const primed of [false, true]) {
        const runtime = open();
        try {
          const ledger = await runtime.runPromise(Ledger);
          expect(await runtime.runPromise(ledger.sourceCommitAt(removed))).toBe(cid);
          const era = (cut: typeof before) => runtime.runPromise(ledger.ownershipEraAt(cut));
          if (primed) expect(await era(before)).toBe(1);
          await expect(era(removed)).rejects.toThrow("ownership fence");
          const head = await runtime.runPromise(ledger.end);
          const attempt = new Message({
            id: Bun.randomUUIDv7(),
            ts: "2026-12-19T00:00:00.000Z",
            from: "codex/owner",
            to: ["claude/recipient"],
            kind: "message",
            body: "must not commit",
          });
          await expect(
            runtime.runPromise(ledger.admit(attempt, { ...removed, head }))
          ).rejects.toThrow("ownership fence");
          expect(await runtime.runPromise(ledger.end)).toBe(head);
          expect(await era(before)).toBe(1);
        } finally {
          await runtime.dispose();
        }
      }
      expect(active).toEqual([["successor-1", 1]]);
      expect(changes).toHaveLength(2);
      expect(changes).toContainEqual(["competing", before.head + 1, true]);
      expect(changes).toContainEqual(["competing", removed.head, false]);
    };
    await check();
    await forceIndex("urn:later", removed.head);
    await check();
    await server.restart(flureeBin);
    await check();
  } finally {
    await server.stop();
  }
}, 30_000);
