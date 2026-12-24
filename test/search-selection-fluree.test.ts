// Search's one ranking evaluation and its hydration on the real query engine: how Fluree groups
// an entry's typed nodes, and whether each node's identity survives into a later call at t.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { layerFluree } from "@agent-bus/app/ledger";
import { Message, MessageJson, Origin } from "@agent-bus/protocol/messages";
import { QueryGateway } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import { history, search } from "../services/bus/src/service/model/policy/catalogue.ts";
import {
  PROCESS_POLICY,
  RankedSelections,
  make as selectionStore,
} from "../services/bus/src/service/model/policy/ranked-selections.ts";
import { Ledger } from "../src/Ledger.ts";
import { freshLedger, insertRaw } from "./fluree-server.ts";

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
const encodeJson = Schema.encodeSync(MessageJson);
let n = 0;
const message = (body: string, extra: Partial<{ subject: string }> = {}) =>
  new Message({
    id: `q-${String(++n).padStart(4, "0")}`,
    ts: new Date(Date.parse("2026-11-01T09:00:00Z") + n * 60_000).toISOString(),
    from: "claude/a",
    to: ["codex/b"],
    kind: "message",
    body,
    ...extra,
    origin: new Origin({ host: "h", cwd: "/w" }),
  });

type Json = Record<string, unknown>;
type Ranked = [number, string, number, ReadonlyArray<string>];

/** A node without its context, to sit in a graph with others. */
const bare = (node: Json) => {
  const { "@context": _, ...rest } = node;
  return rest;
};

test("one grouped evaluation keeps every node of an entry, and hydration reads each back at t", async () => {
  const config = await freshLedger("search-selection");
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      layerFluree(config).pipe(Layer.provide(platform)),
      Layer.effect(RankedSelections, selectionStore(PROCESS_POLICY))
    )
  );
  const gateway = await runtime.runPromise(QueryGateway);
  // The first pin creates the ledger.
  await runtime.runPromise(gateway.pin);
  const insert = (node: unknown) => insertRaw(config, node);
  const context = toNode(message("unused"), "")["@context"];
  /** The entry's canonical node, and a second node of the same entry under `iri`. */
  const twin = (m: Message, json: string | undefined, iri: string, other = m) => {
    stored(m, canonical(m), encodeJson(m));
    stored(m, iri, json ?? null);
    const { "bus:json": _json, ...second } = bare(toNode(other, ""));
    return insert({
      "@context": context,
      "@graph": [
        bare(toNode(m, encodeJson(m))),
        {
          ...second,
          ...(json === undefined ? {} : { "bus:json": json }),
          "@id": iri,
        },
      ],
    });
  };

  const valid: Array<Message> = [];
  const damaged: Array<Message> = [];
  /** Each entry's nodes and their stored encodings, as inserted; a blank node is named "_:". */
  const nodes = new Map<string, Array<[string, string | null]>>();
  const stored = (m: Message, iri: string, ...json: Array<string | null>) =>
    nodes.set(m.id, [
      ...(nodes.get(m.id) ?? []),
      ...json.map((j): [string, string | null] => [iri, j]),
    ]);
  const canonical = (m: Message) => `urn:agent-bus:message:${m.id}`;
  const clean = message("kiwi clean");
  await insert(toNode(clean, encodeJson(clean)));
  stored(clean, canonical(clean), encodeJson(clean));
  valid.push(clean);
  const copies = message("kiwi copies");
  await insert({
    ...toNode(copies, encodeJson(copies)),
    "bus:json": [encodeJson(copies), `${encodeJson(copies)} `],
  });
  stored(copies, canonical(copies), encodeJson(copies), `${encodeJson(copies)} `);
  damaged.push(copies);
  const same = message("kiwi same json on two nodes");
  await twin(same, encodeJson(same), `urn:agent-bus:alt:${same.id}`);
  valid.push(same);
  const differing = message("kiwi differing json on two nodes");
  await twin(differing, `${encodeJson(differing)} `, `urn:agent-bus:alt:${differing.id}`);
  damaged.push(differing);
  const missing = message("kiwi second node without json");
  await twin(missing, undefined, `urn:agent-bus:alt:${missing.id}`);
  damaged.push(missing);
  const compact = message("kiwi alias in the bus namespace");
  // Inserted under the compact form; it is stored, and read back, in the bus namespace.
  await twin(compact, encodeJson(compact), `bus:alias-${compact.id}`);
  valid.push(compact);
  const other = message("kiwi only a non-canonical node");
  await insert({ ...toNode(other, encodeJson(other)), "@id": `urn:other:${other.id}` });
  stored(other, `urn:other:${other.id}`, encodeJson(other));
  valid.push(other);
  const blank = message("kiwi blank node");
  const { "@id": _id, ...blankNode } = toNode(blank, encodeJson(blank));
  await insert(blankNode);
  stored(blank, "_:", encodeJson(blank));
  valid.push(blank);
  // Only the two conflicting encodings together make the split entry damaged.
  const split = message("kiwi kiwi kiwi split entry", { subject: "unrelated words" });
  const alias = new Message({ ...split, to: ["codex/c"], body: "kiwi words and more words" });
  const aliasIri = `urn:agent-bus:alt:${split.id}`;
  await twin(split, encodeJson(alias), aliasIri, alias);
  damaged.push(split);
  // Extra graph values can repeat the same subject. Keep its best positive score once.
  const multi = message("kiwi briefly", { subject: "kiwi in the subject" });
  await insert({
    ...toNode(multi, encodeJson(multi)),
    "bus:body": [multi.body, "kiwi kiwi kiwi", "ordinary"],
    "bus:subject": [multi.subject, "different"],
  });
  stored(multi, canonical(multi), encodeJson(multi));
  valid.push(multi);
  for (const fields of [
    message("vanilla body", { subject: "kiwi subject alone" }),
    message("kiwi kiwi kiwi brief", { subject: "kiwi in longer subject text" }),
  ]) {
    await insert(toNode(fields, encodeJson(fields)));
    stored(fields, canonical(fields), encodeJson(fields));
    valid.push(fields);
  }
  const decoy = message("vanilla body", { subject: "vanilla subject" });
  await insert({
    ...toNode(decoy, encodeJson(decoy)),
    "bus:otherText": { "@value": "kiwi", "@type": "https://ns.flur.ee/db#fullText" },
  });
  const entries = valid.length + damaged.length;

  const select = (t: number, limit: number) =>
    runtime.runPromise(
      gateway.jsonld(t, {
        select: ["?t", "?id", "(as (max ?score) ?best)", "(as (collect-distinct ?m) ?subjects)"],
        values: [["?q"], [["kiwi"]]],
        where: [
          { "@id": "?m", "@type": "bus:Message" },
          { "@id": "?m", "bus:id": { "@value": "?id", "@t": "?t" } },
          ["union", { "@id": "?m", "bus:body": "?text" }, { "@id": "?m", "bus:subject": "?text" }],
          ["bind", "?score", "(fulltext ?text ?q)"],
          ["filter", "(> ?score 0)"],
        ],
        groupBy: ["?t", "?id"],
        orderBy: [["desc", "?best"], "?t", "?id"],
        limit,
      })
    ) as Promise<Array<Ranked>>;
  // A new ledger's index can briefly find nothing.
  const { head } = await runtime.runPromise(gateway.pin);
  let ranked: Array<Ranked> = [];
  const everyId = [...valid, ...damaged].map((m) => m.id).sort();
  const idsOf = (rows: ReadonlyArray<Ranked>) => rows.map(([, id]) => id).sort();
  for (let attempt = 0; attempt < 60 && ranked.length < entries; attempt++) {
    ranked = await select(head, 100);
    if (ranked.length < entries) await Bun.sleep(100);
  }
  expect(idsOf(ranked)).toEqual(everyId);
  for (const row of ranked) expect(Array.isArray(row[3])).toBe(true);
  const subjectsOf = (rows: ReadonlyArray<Ranked>, m: Message) =>
    [...(rows.find(([, id]) => id === m.id)?.[3] ?? [])].sort();
  // Subjects come back as an array even when single, a bus-namespace IRI compacted, and a blank
  // node as its label.
  expect(subjectsOf(ranked, clean)).toEqual([`urn:agent-bus:message:${clean.id}`]);
  expect(subjectsOf(ranked, compact)).toEqual(
    [`bus:alias-${compact.id}`, `urn:agent-bus:message:${compact.id}`].sort()
  );
  expect(subjectsOf(ranked, blank)).toEqual([expect.stringMatching(/^_:/)]);

  // Either copy can win as corpus statistics change. Both must score and stay in the group.
  const perNode = (await runtime.runPromise(
    gateway.jsonld(head, {
      select: ["?m", "(as (max ?score) ?best)"],
      values: [["?q"], [["kiwi"]]],
      where: [
        { "@id": "?m", "bus:id": split.id },
        ["union", { "@id": "?m", "bus:body": "?text" }, { "@id": "?m", "bus:subject": "?text" }],
        ["bind", "?score", "(fulltext ?text ?q)"],
        ["filter", "(> ?score 0)"],
      ],
      groupBy: ["?m"],
    })
  )) as Array<[string, number]>;
  const scoreOf = (iri: string) => perNode.find(([m]) => m === iri)?.[1] ?? 0;
  const scores = [scoreOf(canonical(split)), scoreOf(aliasIri)];
  expect(Math.min(...scores)).toBeGreaterThan(0);
  expect(new Set(scores).size).toBe(2);
  const splitIndex = ranked.findIndex(([, id]) => id === split.id);
  expect(ranked[splitIndex]?.[2]).toBe(Math.max(...scores));
  // A limit ending at this entry must include every positive node even for the lower score.
  const cutAt = splitIndex + 1;
  const sorted = (rows: ReadonlyArray<Ranked>) =>
    rows.map(([t, id, score, subjects]) => [t, id, score, [...subjects].sort()]);
  for (const limit of [cutAt, cutAt + 1]) {
    const cut = await select(head, limit);
    expect(sorted(cut)).toEqual(sorted(ranked.slice(0, limit)));
    expect(subjectsOf(cut, split)).toEqual([aliasIri, canonical(split)].sort());
  }

  // Hydration through the captured subjects reads back exactly the stored relation: each node's
  // own (t, id) and every encoding, a missing one as null.
  const tOf = new Map(ranked.map(([t, id]) => [id, t]));
  const subjects = ranked.flatMap(([, , , s]) => s);
  const hydrated = (await runtime.runPromise(
    gateway.jsonld(head, {
      selectDistinct: ["?m", "?t", "?id", "?json"],
      values: [["?m"], subjects.map((subject) => [{ "@type": "@id", "@value": subject }])],
      where: [
        { "@id": "?m", "bus:id": { "@value": "?id", "@t": "?t" } },
        ["optional", { "@id": "?m", "bus:json": "?json" }],
      ],
    })
  )) as Array<[string, number, string, string | null]>;
  const named = (iri: string) => (iri.startsWith("_:") ? "_:" : iri);
  const expected = [...nodes].flatMap(([id, list]) =>
    list.map(([iri, json]) => [iri, tOf.get(id), id, json])
  );
  const key = (row: ReadonlyArray<unknown>) => JSON.stringify(row);
  expect(hydrated.map(([m, t, id, json]) => key([named(m), t, id, json])).sort()).toEqual(
    expected.map(key).sort()
  );

  // The shared sender includes every positive node, including both sides of the split entry.
  const validIds = new Set(valid.map((m) => m.id));
  const expectedRanking = ranked
    .filter(([, id]) => validIds.has(id))
    .map(([t, id, score]) => [t, id, score]);
  for (const scope of [{}, { participants: ["claude/a"] }]) {
    const whole = await runtime.runPromise(
      search.run({ text: "kiwi", limit: 50, ...scope }, { t: head }, undefined)
    );
    expect(whole.rows.map(({ t, id, score }) => [t, id, score])).toEqual(expectedRanking);
    expect(whole).toMatchObject({ damaged: damaged.length, exhausted: true });
  }

  // Scope applies to each node before grouping. Only the participating twin supplies a score
  // and an encoding. A match on the other twin alone must never qualify this one.
  const scoped = (participant: string, text: string) =>
    runtime.runPromise(
      search.run({ text, participants: [participant], limit: 50 }, { t: head }, undefined)
    );
  for (const [recipient, iri] of [
    ["codex/b", canonical(split)],
    ["codex/c", aliasIri],
  ] as const) {
    const page = await scoped(recipient, "kiwi");
    expect(page.rows.find((row) => row.id === split.id)).toMatchObject({
      to: [recipient],
      score: scoreOf(iri),
    });
  }
  expect(await scoped("claude/a", "split")).toMatchObject({
    rows: [{ id: split.id, to: ["codex/b"] }],
    damaged: 0,
  });
  expect(await scoped("codex/c", "split")).toMatchObject({ rows: [], damaged: 0 });

  // Pages of one are the same traversal, and writes after t neither leak into nor damage it:
  // another copy of a valid entry, and a new match.
  const paged: Array<string> = [];
  let page = await runtime.runPromise(
    search.run({ text: "kiwi", limit: 1 }, { t: head }, undefined)
  );
  paged.push(...page.rows.map((row) => row.id));
  await insert(toNode(clean, `${encodeJson(clean)}   `));
  const late = message("kiwi written after the traversal began");
  await insert(toNode(late, encodeJson(late)));
  while (page.next !== undefined) {
    page = await runtime.runPromise(
      search.run({ text: "kiwi", limit: 1 }, { cursor: page.next }, undefined)
    );
    paged.push(...page.rows.map((row) => row.id));
  }
  expect(paged.sort()).toEqual(valid.map((m) => m.id).sort());
  expect(page).toMatchObject({ damagedTotal: damaged.length, exhausted: true });

  // A history position has no ranking handle. A cursor that proves only the
  // first commit cannot identify the history at the selected transaction.
  // At the blank node's commit, the newest two entries (it and the non-canonical one) are valid.
  const at = tOf.get(blank.id) as number;
  const latest = await runtime.runPromise(
    history.run({ direction: "backward", limit: 2 }, { t: at }, undefined)
  );
  expect(latest.rows.map((row) => row.id)).toEqual([blank.id, other.id]);
  const last = latest.rows.at(-1);
  const { limit: _limit, ...hashed } = latest.args as Json;
  const sortedJson = (value: unknown): string =>
    Array.isArray(value)
      ? `[${value.map(sortedJson).join(",")}]`
      : typeof value === "object" && value !== null
        ? `{${Object.keys(value)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${sortedJson((value as Json)[key])}`)
            .join(",")}}`
        : JSON.stringify(value);
  const legacy = {
    v: 1,
    cv: 1,
    op: "history",
    h: createHash("sha256")
      .update(sortedJson(hashed))
      .digest()
      .subarray(0, 16)
      .toString("base64url"),
    i: latest.ledger,
    t: at,
    n: 2,
    p: { before: [last?.t, last?.id] },
    u: 0,
  };
  // /show returns a base32 CID. Its final 32 bytes are the SHA-256
  // digest, independent of the catalogue's transaction metadata query.
  const cid = await runtime.runPromise(
    Effect.flatMap(Ledger, (ledger) =>
      ledger.sourceCommitAt({ head: at, incarnation: latest.ledger })
    )
  );
  expect(cid).toMatch(/^b[a-z2-7]+$/);
  const bits = [...cid.slice(1)]
    .map((c) => "abcdefghijklmnopqrstuvwxyz234567".indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const end = bits.length - (bits.length % 8);
  const commit = BigInt(`0b${bits.slice(end - 256, end)}`)
    .toString(16)
    .padStart(64, "0");
  expect(await runtime.runPromise(gateway.inspect(at))).toMatchObject({ snapshot: { commit } });
  const handBuilt = {
    ...legacy,
    v: 2,
    i: createHash("sha256")
      .update(JSON.stringify([latest.ledger, at, commit]))
      .digest("base64url"),
  };
  const issued = JSON.parse(Buffer.from((latest.next as string).slice(4), "base64url").toString());
  expect(issued).toEqual(handBuilt);
  expect(latest.next?.length).toBeLessThanOrEqual(1024);
  const encoded = (payload: Json) =>
    `bq1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  const refused = await runtime.runPromise(
    Effect.flip(
      history.run({ direction: "backward", limit: 2 }, { cursor: encoded(legacy) }, undefined)
    )
  );
  expect(refused._tag).toBe("InvalidQuery");
  expect(refused.message).toContain("predates commit verification");
  const continued = (cursor: string) =>
    runtime.runPromise(history.run({ direction: "backward", limit: 2 }, { cursor }, undefined));
  expect((await continued(encoded(handBuilt))).rows).toEqual(
    (await continued(latest.next as string)).rows
  );
  await runtime.dispose();
});
