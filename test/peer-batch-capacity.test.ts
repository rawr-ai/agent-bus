import { expect, test } from "bun:test";
import { carrierBytes } from "@agent-bus/protocol/carrier";
import type { LedgerError } from "@agent-bus/protocol/errors";
import { QueryGateway } from "@agent-bus/store/contract";
import { Effect, Exit, Layer, Semaphore } from "effect";
import { FetchHttpClient } from "effect/http";
import { records } from "../services/bus/src/service/db/stores/orientation.ts";
import {
  activitiesAt,
  directAt,
  logAt,
  presencesOf,
  type Shown,
} from "../services/bus/src/service/model/policy/activity-read.ts";
import { commandIri, messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import { makeQueryExecution } from "../services/bus/src/service/model/policy/query-execution.ts";
import { layerFluree } from "./fluree-fixture.ts";
import { ledgerReads } from "./query-observations.ts";

const url = "http://peer-batch.invalid";
const ledger = "fixture:main";
const cut = 19;
const queryPath = `/v1/fluree/query/${encodeURIComponent(`${ledger}@t:${cut}`)}`;
const cap = 32 * 1024 * 1024;
const invalid = "Fluree returned an invalid response.";
const joinedAt = "2026-10-01T00:00:00.000Z";
const deliveredAt = "2026-10-01T01:00:00.000Z";
const peers = [
  { address: "claude/first", after: 6, mutes: [{ scope: "programme" }] },
  { address: "claude/second", after: 8, mutes: [{ scope: "topic", topic: "watch" }] },
] as const;
const addresses = peers.map(({ address }) => address);
const presenceRows = peers.map(({ address }, i) => {
  const id = `join-${i}`;
  const t = 2 + i;
  const json = JSON.stringify({
    id,
    ts: joinedAt,
    from: address,
    to: ["*"],
    kind: "presence",
    body: "joined",
    presence: { runtime: "claude", status: "joined", topics: [], session: address },
  });
  return [messageIri(id), t, t, id, json, address];
});
const commandRows = peers.map(({ address, after, mutes }, i) => [
  commandIri(`inactive-${i}`),
  JSON.stringify({
    address,
    runtime: "claude",
    session: address,
    run: `join-${i}`,
    activity: "inactive",
    mutes,
  }),
  after,
]);
const directRows = [
  [
    [
      12,
      "direct",
      JSON.stringify({
        id: "direct",
        ts: deliveredAt,
        from: "claude/sender",
        to: [peers[0].address],
        kind: "message",
        body: "direct mail",
      }),
    ],
  ],
  [[13, "damaged", null]],
] as const;
const unionRows = directRows.flatMap((rows, i) => rows.map((row) => [addresses[i], ...row]));
const shown: Array<[string, Shown]> = [
  [peers[0].address, { activity: "active", activeSince: deliveredAt, mutes: peers[0].mutes }],
  [
    peers[1].address,
    { activity: "unknown", activityReason: "damaged-mail", mutes: peers[1].mutes },
  ],
];

const encoder = new TextEncoder();
const spaces = new Uint8Array(64 * 1024).fill(32);
const streamed = (text: string, { bytes, open }: { bytes?: number; open?: boolean } = {}) => {
  const prefix = encoder.encode(text);
  const waiting = Promise.withResolvers<void>();
  const state = { emitted: 0, cancelled: false, waiting: waiting.promise };
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const remaining = (bytes ?? prefix.length) - state.emitted;
          if (state.emitted === 0 || remaining > 0) {
            const chunk = state.emitted === 0 ? prefix : spaces.subarray(0, remaining);
            controller.enqueue(chunk);
            state.emitted += chunk.length;
          } else if (open) {
            waiting.resolve();
            return new Promise<void>(() => {});
          } else controller.close();
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 }
    )
  );
  return { response, state };
};

type Attempt = {
  readonly path: string;
  readonly kind: string;
  readonly where: unknown;
  readonly signal: AbortSignal | null | undefined;
};

const fixture = (
  union: Response | (() => Response),
  replyToFirst = () => streamed(JSON.stringify(directRows[0]), { bytes: cap / 2 }).response
) => {
  const attempts: Attempt[] = [];
  const failures: Array<{ readonly error: LedgerError; readonly isMarker: boolean }> = [];
  const transport = async (input: string | URL | Request, init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
    const target = new URL(request.url);
    expect(target.origin).toBe(url);
    if (request.method === "GET" && target.pathname.startsWith("/v1/fluree/show/")) {
      return Response.json({ id: "offline-incarnation" });
    }
    const body = (await request.json()) as {
      readonly select?: ReadonlyArray<string>;
      readonly where: ReadonlyArray<unknown>;
    };
    const clause = body.where[0];
    const serialized = JSON.stringify(clause);
    const recipient = addresses.find(
      (address) => serialized === JSON.stringify(["values", ["?recipient", [address]]])
    );
    const kind =
      Array.isArray(clause) && clause[0] === "union"
        ? "union"
        : (recipient ?? (body.select?.includes("?jt") ? "presence" : "commands"));
    attempts.push({ path: target.pathname, kind, where: body.where, signal: init?.signal });
    switch (kind) {
      case "presence":
        return Response.json(presenceRows);
      case "commands":
        return Response.json(commandRows);
      case "union":
        return typeof union === "function" ? union() : union;
      case peers[0].address:
        return replyToFirst();
      case peers[1].address:
        return streamed(JSON.stringify(directRows[1]), { bytes: cap / 2 }).response;
      default:
        throw new Error("Unexpected fixture query");
    }
  };
  const platform = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        Object.assign(transport, { preconnect: fetch.preconnect })
      )
    )
  );
  const read = Effect.flatMap(QueryGateway, (gateway) =>
    activitiesAt(
      QueryGateway.of({
        ...gateway,
        jsonld: (t, body, marker, commit) =>
          gateway.jsonld(t, body, marker, commit).pipe(
            Effect.tapError((error) =>
              Effect.sync(() => {
                failures.push({ error, isMarker: error === marker });
              })
            )
          ),
      }),
      cut,
      addresses,
      "peers"
    )
  ).pipe(
    Effect.provide(layerFluree({ url, ledger }, { existingOnly: true })),
    Effect.provide(platform)
  );
  return {
    attempts,
    failures,
    read,
    expectRequests: (kinds: ReadonlyArray<string>) => {
      expect(attempts.map(({ kind }) => kind)).toEqual(["presence", "commands", "union", ...kinds]);
      expect(attempts.every(({ path, signal }) => path === queryPath && signal?.aborted)).toBe(
        true
      );
    },
  };
};

const fromRows = (...replies: unknown[]) =>
  QueryGateway.of({
    pin: Effect.die("unexpected pin"),
    inspect: () => Effect.die("unexpected lookup"),
    jsonld: () => Effect.sync(() => replies.shift()),
    sparql: () => Effect.die("unexpected SPARQL"),
  });

test("station peers counts both escaped copies across pages and refuses the whole list on overflow", async () => {
  const count = 505;
  const limit = 8 * 1024 * 1024 - 64 * 1024;
  const roster = (padding = "", tail = "") =>
    Array.from({ length: count }, (_, i) => {
      const id = `join-${i}`;
      const from = `fixture/peer-${i}`;
      const note = `東京\\\n${padding}${i === 0 ? tail : ""}`;
      const json = JSON.stringify({
        id,
        ts: joinedAt,
        from,
        to: ["*"],
        kind: "presence",
        body: "joined",
        presence: { runtime: "other", status: "joined", topics: [], session: from, note },
      });
      return [messageIri(id), i + 1, i + 1, id, json, from] as const;
    });
  let rows = roster();
  const gateway = QueryGateway.of({
    ...ledgerReads(Effect.succeed({ head: count, incarnation: ledger })),
    jsonld: (_t, query) =>
      Effect.sync(() => {
        if (query.selectDistinct) return rows.map(([, t, , id, json]) => [t, id, json]);
        if (Array.isArray(query.select) && query.select[0] === "?m") return rows;
        return []; // No commands or direct messages.
      }),
    sparql: () => Effect.die("unexpected SPARQL"),
  });
  const writer = makeQueryExecution(gateway, Semaphore.makeUnsafe(4), records);
  const resident = () => Effect.runPromise(writer.peers());
  const small = await resident();
  expect(small.peers).toHaveLength(count);
  expect(await Effect.runPromise(writer.stationPeers())).toEqual(small);

  // A quote takes two bytes in JSON and four in the text copy. Leave room
  // in the first note to hit the boundary exactly with ASCII and a newline.
  const free = limit - carrierBytes(small);
  const quotes = '"'.repeat(Math.floor((free - 10) / (6 * count)));
  const rest = free - 6 * quotes.length * count;
  const tail = (rest % 2 ? "\n" : "") + "a".repeat((rest - (rest % 2) * 5) / 2);
  rows = roster(quotes, tail);
  const exact = await Effect.runPromise(writer.stationPeers());
  expect(carrierBytes(exact)).toBe(limit);
  expect(exact.peers).toHaveLength(count);

  // Two ASCII characters cost four bytes across both copies, a newline five.
  rows = roster(quotes, tail.slice(0, -2) + "\n");
  const [over, refusal] = await Promise.all([
    resident(),
    Effect.runPromise(Effect.flip(writer.stationPeers())),
  ]);
  expect(carrierBytes(over)).toBe(limit + 1);
  expect(refusal).toMatchObject({
    _tag: "InvalidQuery",
    message: expect.stringContaining("bus_run_query"),
  });
  // Escaping alone can take an otherwise modest roster past the private link.
  rows = roster('"'.repeat(2800));
  const large = await resident();
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(8 * 1024 * 1024);
  expect(carrierBytes(large)).toBeGreaterThan(8 * 1024 * 1024);
  expect(await Effect.runPromise(Effect.flip(writer.stationPeers()))).toMatchObject({
    _tag: "InvalidQuery",
    message: expect.stringContaining("bus_run_query"),
  });
  const first = await Effect.runPromise(writer.run({ name: "peers", args: { limit: 2 } }));
  expect(first.rows).toHaveLength(2);
  expect(first.next).toBeDefined();
});

test("both presence dates and every command must belong to the selected history", async () => {
  const presence = (entry: number | null, id: number | null) =>
    presenceRows.map(([iri, , , ...fields]) => [iri, entry, id, ...fields]);
  for (const bad of [0, 1.5, cut + 1]) {
    for (const dates of [presence(bad, 2), presence(2, bad)]) {
      await expect(Effect.runPromise(presencesOf(dates, cut))).rejects.toMatchObject({
        message: invalid,
      });
    }
    const commands = commandRows.map(([iri, json]) => [iri, json, bad]);
    await expect(
      Effect.runPromise(logAt(fromRows(presenceRows, commands), cut))
    ).rejects.toMatchObject({ message: invalid });
  }
  for (const [entry, id] of [
    [null, 2],
    [3, null],
    [3, 2],
  ] as const) {
    const [first] = await Effect.runPromise(presencesOf(presence(entry, id), cut));
    expect(first).toMatchObject({ t: entry ?? id, entryT: entry });
  }
  await expect(Effect.runPromise(presencesOf(presence(null, null), cut))).rejects.toMatchObject({
    _tag: "LedgerError",
  });
  const log = await Effect.runPromise(
    logAt(fromRows([...presenceRows].reverse(), [...commandRows].reverse()), cut)
  );
  expect(log.map(({ t }) => t)).toEqual([2, 3, 6, 8]);
});

test("an individual scan checks the entire page before accepting its first qualifying message", async () => {
  const { address, after } = peers[0];
  const hit = directRows[0][0];
  for (const row of [
    [after, "old", null],
    [12.5, "fractional", null],
    [cut + 1, "future", null],
    [11, "reversed", null],
    [12, "a", null],
  ]) {
    await expect(
      Effect.runPromise(directAt(fromRows([hit, row]), address, after, cut))
    ).rejects.toMatchObject({ message: invalid });
  }
  const full = Array.from({ length: 201 }, (_, i) => [12, String(i).padStart(3, "0"), null]);
  const read = (rows: unknown[]) =>
    Effect.runPromise(directAt(fromRows(full, rows), address, after, cut));
  await expect(read([full[199], hit])).rejects.toMatchObject({ message: invalid });
  expect(await read([full[200], full[200], hit])).toEqual({
    found: { t: 12, ts: deliveredAt },
    damaged: true,
    complete: true,
  });
  await expect(
    Effect.runPromise(directAt(fromRows([...full, hit]), address, after, cut))
  ).rejects.toMatchObject({ message: invalid });
});

test("aggregate overflow cannot turn a future result into an independent activation", async () => {
  const union = streamed(JSON.stringify(unionRows), { bytes: cap + 1, open: true });
  const f = fixture(union.response, () =>
    Response.json([directRows[0][0], [cut + 1, "future", null]])
  );
  await expect(Effect.runPromise(f.read)).rejects.toMatchObject({ message: invalid });
  f.expectRequests([peers[0].address]);
  expect(union.state.cancelled).toBe(true);
});

test("only the aggregate response crosses the byte cap and the pinned direct scans recover", async () => {
  const union = streamed(JSON.stringify(unionRows), { bytes: cap + 1, open: true });
  const f = fixture(union.response, () => {
    // Release the oversized request and its body before starting the first direct scan.
    expect(f.attempts[2]?.signal?.aborted).toBe(true);
    expect(union.state.cancelled).toBe(true);
    return streamed(JSON.stringify(directRows[0]), { bytes: cap / 2 }).response;
  });

  expect([...(await Effect.runPromise(f.read))]).toEqual(shown);
  expect(union.state.emitted).toBe(cap + 1);
  expect(f.failures).toEqual([
    { error: expect.objectContaining({ message: invalid }), isMarker: true },
  ]);
  f.expectRequests(addresses);
  expect(f.attempts[2]?.where).toEqual([
    [
      "union",
      ...peers.map(({ address, after }) => [
        [
          "query",
          expect.objectContaining({
            where: expect.arrayContaining([
              ["values", ["?recipient", [address]]],
              ["filter", `(> ?t ${after})`],
            ]),
          }),
        ],
      ]),
    ],
  ]);
  for (const [i, { address, after }] of peers.entries()) {
    expect(f.attempts[3 + i]?.where).toEqual(
      expect.arrayContaining([
        ["values", ["?recipient", [address]]],
        ["filter", `(> ?t ${after})`],
      ])
    );
  }
});

test("an aggregate response at the byte cap supplies both peers without individual requests", async () => {
  const union = streamed(JSON.stringify(unionRows), { bytes: cap });
  const f = fixture(union.response);
  expect([...(await Effect.runPromise(f.read))]).toEqual(shown);
  expect(union.state.emitted).toBe(cap);
  expect(f.failures).toEqual([]);
  f.expectRequests([]);
});

test.each([
  [
    "HTTP refusal",
    () => new Response(null, { status: 413 }),
    "Fluree request failed (HTTP 413).",
    [false],
  ],
  [
    "transport refusal",
    () => {
      throw new Error("offline transport refusal");
    },
    "Fluree could not complete the request.",
    [false],
  ],
  ["malformed JSON", () => new Response("["), invalid, [false]],
  ["invalid rows", () => Response.json([["bad-row"]]), invalid, []],
  ["unknown peer", () => Response.json([["unknown", ...directRows[0][0]]]), invalid, []],
  ["before its anchor", () => Response.json([[addresses[1], 7, "old", null]]), invalid, []],
  ["at its anchor", () => Response.json([[addresses[0], 6, "same", null]]), invalid, []],
  ["after the cut", () => Response.json([[addresses[0], cut + 1, "new", null]]), invalid, []],
  [
    "decreasing time",
    () =>
      Response.json([
        [addresses[0], 12, "a", null],
        [addresses[0], 11, "b", null],
      ]),
    invalid,
    [],
  ],
  [
    "decreasing tied id",
    () =>
      Response.json([
        [addresses[0], 12, "b", null],
        [addresses[0], 12, "a", null],
      ]),
    invalid,
    [],
  ],
  [
    "too many for one peer",
    () =>
      Response.json(
        Array.from({ length: 202 }, (_, i) => [addresses[0], 12, String(i).padStart(3, "0"), null])
      ),
    invalid,
    [],
  ],
  [
    "invalid fifth row after qualifying mail",
    () =>
      Response.json([
        unionRows[0],
        ...["e", "f", "g"].map((id) => [addresses[0], 12, id, null]),
        [addresses[0], 13, "h", false],
      ]),
    invalid,
    [],
  ],
] as const)(
  "%s in the aggregate read ends it without individual requests",
  async (_kind, reply, message, markerMatches) => {
    const f = fixture(reply);
    await expect(Effect.runPromise(f.read)).rejects.toMatchObject({ _tag: "LedgerError", message });
    f.expectRequests([]);
    expect(f.failures.map(({ isMarker }) => isMarker)).toEqual([...markerMatches]);
  }
);

test("overflow on the first individual request fails without a second individual request", async () => {
  const union = streamed(JSON.stringify(unionRows), { bytes: cap + 1, open: true });
  const first = streamed(JSON.stringify(directRows[0]), { bytes: cap + 1, open: true });
  const f = fixture(union.response, () => first.response);
  await expect(Effect.runPromise(f.read)).rejects.toMatchObject({
    _tag: "LedgerError",
    message: `Fluree's response exceeded ${cap} bytes; narrow the query.`,
  });
  expect(f.failures.map(({ isMarker }) => isMarker)).toEqual([true, false]);
  expect(union.state.cancelled).toBe(true);
  expect(first.state.cancelled).toBe(true);
  f.expectRequests([peers[0].address]);
});

test("a full first batch page counts against the independent scan budget", async () => {
  const address = peers[0].address;
  let pages = 0;
  const page = () => {
    const start = 200 * pages++;
    if (pages > 50) throw new Error("Direct scan exceeded its page budget");
    return Array.from({ length: 201 }, (_, i) => {
      const id = String(start + i).padStart(5, "0");
      const json = JSON.stringify({
        id,
        ts: deliveredAt,
        from: address,
        to: [address],
        kind: "message",
        body: "self",
      });
      return [12, id, json];
    });
  };
  const f = fixture(
    () => Response.json(page().map((row) => [address, ...row])),
    () => Response.json(page())
  );
  const result = await Effect.runPromise(f.read);
  expect(pages).toBe(50);
  expect(result.get(address)).toEqual({
    activity: "unknown",
    activityReason: "incomplete-scan",
    mutes: peers[0].mutes,
  });
  expect(result.get(peers[1].address)).toEqual({ activity: "inactive", mutes: peers[1].mutes });
  f.expectRequests(Array.from({ length: 49 }, () => address));
});

test("interrupting a stalled aggregate body releases it without individual requests", async () => {
  const union = streamed("[", { open: true });
  const f = fixture(union.response);
  const abort = new AbortController();
  const exit = Effect.runPromiseExit(f.read, { signal: abort.signal });
  try {
    await Promise.race([
      union.state.waiting,
      exit.then(() => {
        throw new Error("The read ended before the aggregate body stalled");
      }),
    ]);
  } finally {
    abort.abort();
    expect(Exit.hasInterrupts(await exit)).toBe(true);
  }
  expect(union.state.cancelled).toBe(true);
  expect(f.failures).toEqual([]);
  f.expectRequests([]);
});
