import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { type LedgerError, Message, Presence } from "../src/domain.ts";
import { layerFluree } from "../src/Fluree.ts";
import { Ledger, messageIri } from "../src/Ledger.ts";
import { readMailboxSlice, servedPrefix } from "../src/mailbox-read.ts";

const from = 3;
const incarnation = "history-fixture";
const address = "claude/inbox";
const subscriber = {
  address,
  presence: new Presence({ status: "joined", runtime: "claude", topics: [] }),
  joinId: "joined",
};

interface Stored {
  readonly t: number;
  readonly message: Message;
}

const mail = (t: number, id: string, to = address, body = id): Stored => ({
  t,
  message: new Message({
    id,
    ts: "2026-12-13T00:00:00Z",
    from: "other/sender",
    to: [to],
    kind: "message",
    body,
  }),
});

const carrier = ({ t, message }: Stored) => [messageIri(message.id), JSON.stringify(message), t];

type Route = readonly [string, string, string, number, boolean, string];
interface HistoryRequest {
  readonly kind: "carrier" | "inventory" | "types" | "routes";
  readonly start: number;
  readonly stop: number;
  readonly values: string | undefined;
}

const historyKinds = new Map<string, HistoryRequest["kind"]>([
  ['["?m","?json","?t"]', "carrier"],
  ['["?m","?t"]', "inventory"],
  ['["?m","?t","?op"]', "types"],
  ['["?m","?p","?value","?t","?op","?datatype"]', "routes"],
]);

interface ProviderFixture {
  readonly cutAt: number;
  readonly entries: ReadonlyArray<Stored>;
  readonly routeEdits?: ReadonlyArray<Route>;
  readonly visible?: (entry: Stored, query: HistoryRequest) => boolean;
  readonly override?: (query: HistoryRequest) => Response | undefined;
}

const route = (id: string, value: string, t: number, asserted = true): Route => [
  messageIri(id),
  "bus:to",
  value,
  t,
  asserted,
  "xsd:string",
];

const fixture = ({ cutAt, entries, routeEdits = [], visible, override }: ProviderFixture) => {
  const requests: Array<HistoryRequest> = [];
  const cut = { head: cutAt, incarnation };
  const url = "http://mailbox-history-fixture.invalid";
  const ledgerName = "history:main";
  const routing = entries.flatMap(({ t, message }): Array<Route> => {
    const subject = messageIri(message.id);
    return [
      [subject, "bus:id", message.id, t, true, "xsd:string"],
      [subject, "bus:from", message.from, t, true, "xsd:string"],
      ...message.to.map((to) => route(message.id, to, t)),
    ];
  });
  const transport = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const target = new URL(request.url);
    if (target.origin !== url) throw new Error("Unexpected fixture origin.");
    if (target.pathname.startsWith("/v1/fluree/info/"))
      return Response.json({ ledger: { t: cutAt } });
    if (target.pathname.startsWith("/v1/fluree/show/")) return Response.json({ id: incarnation });
    if (target.pathname !== "/v1/fluree/query") return new Response(null, { status: 404 });
    const body: unknown = await request.json();
    if (
      typeof body !== "object" ||
      body === null ||
      !("from" in body) ||
      !("to" in body) ||
      !("select" in body) ||
      typeof body.from !== "string" ||
      typeof body.to !== "string"
    )
      return new Response(null, { status: 400 });
    const start = Number(body.from.match(/@t:(\d+)$/)?.[1]);
    const stop = Number(body.to.match(/@t:(\d+)$/)?.[1]);
    const values = "values" in body ? JSON.stringify(body.values) : undefined;
    const kind = historyKinds.get(JSON.stringify(body.select));
    if (kind === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(stop))
      return new Response(null, { status: 400 });
    const query = { kind, start, stop, values };
    requests.push(query);
    const overridden = override?.(query);
    if (overridden !== undefined) return overridden;
    const within = (t: number) => t >= start && t <= stop;
    const bound = (subject: string) =>
      values === undefined || values.includes(JSON.stringify(subject));
    const selected = entries.filter(
      (entry) => within(entry.t) && (visible?.(entry, query) ?? true)
    );
    switch (kind) {
      case "carrier":
        return Response.json(
          selected.filter(({ message }) => bound(messageIri(message.id))).map(carrier)
        );
      case "inventory":
        return Response.json(selected.map(({ message, t }) => [messageIri(message.id), t]));
      case "types":
        return Response.json(selected.map(({ message, t }) => [messageIri(message.id), t, true]));
      case "routes":
        return Response.json(
          [...routing, ...routeEdits].filter(([subject, , , t]) => within(t) && bound(subject))
        );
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
  const run = <A>(
    program: (service: Ledger["Service"]) => Effect.Effect<A, LedgerError>,
    options?: Parameters<typeof layerFluree>[1]
  ) =>
    Effect.runPromise(
      Effect.flatMap(Ledger, program).pipe(
        Effect.provide(
          layerFluree({ url, ledger: ledgerName }, { existingOnly: true, ...options }).pipe(
            Layer.provide(platform)
          )
        )
      )
    );
  return {
    requests,
    cut,
    run,
    checked: (options?: Parameters<typeof layerFluree>[1]) =>
      run((service) => readMailboxSlice(service, from, cut, subscriber), options),
    ranges: (kind: HistoryRequest["kind"], selective = false) =>
      requests
        .filter((request) => request.kind === kind && (request.values !== undefined) === selective)
        .map(({ start, stop }) => [start, stop]),
  };
};

test("default history reads keep the visibility of each original endpoint", async () => {
  const atWindowEnd = mail(503, "visible-at-503");
  const f = fixture({
    cutAt: 1003,
    entries: [atWindowEnd],
    // A provider policy can hide facts when carrier and type queries end at a later commit.
    visible: (_entry, { stop }) => stop === 503,
  });

  expect(await f.checked()).toEqual({
    entries: [{ message: atWindowEnd.message, end: 503 }],
    damage: undefined,
  });
  expect(f.ranges("carrier")).toEqual([
    [4, 503],
    [504, 1003],
  ]);
  expect(f.ranges("types")).toEqual([
    [4, 503],
    [504, 1003],
  ]);
  expect(f.ranges("routes", true)).toEqual([[4, 1003]]);
});

const unfiltered = { unfilteredHistory: true };

const denseHistory = () => {
  const unread = [
    mail(4, "begin"),
    mail(503, "window-end"),
    mail(504, "next-window"),
    mail(4003, "batch-end"),
    mail(4004, "next-batch"),
  ];
  // Enough distinct typed subjects for a broad route sweep, in commits with no unread mail.
  const other = [
    ...Array.from({ length: 101 }, (_, i) => mail(5 + i, `other-${i}`, "claude/elsewhere")),
    ...[1004, 1504, 2004, 2504, 3004, 3504].map((t) => mail(t, `other-${t}`, "claude/elsewhere")),
  ];
  return { unread, entries: [...unread, ...other] };
};

test("batched carrier, type and broad route reads preserve mail at logical and physical boundaries", async () => {
  const { unread, entries } = denseHistory();
  const evidence = {
    cutAt: 4004,
    entries,
    // This old row precedes the original window of its subject's first type assertion.
    routeEdits: [route("next-window", "claude/elsewhere", 503)],
  };
  const stock = fixture(evidence);
  const batched = fixture(evidence);
  const expected = {
    entries: unread.map(({ t, message }) => ({ end: t, message })),
    damage: undefined,
  };
  expect(await stock.checked()).toEqual(expected);
  expect(await batched.checked(unfiltered)).toEqual(expected);
  for (const kind of ["carrier", "types", "routes"] as const) {
    expect(stock.ranges(kind)).toHaveLength(9);
    expect(batched.ranges(kind)).toEqual([
      [4, 4003],
      [4004, 4004],
    ]);
  }
});

test("aggregate carrier overflow keeps the allowance of each original window", async () => {
  const first = mail(503, "first", address, "é😀".repeat(40));
  const second = mail(504, "second", address, "é😀".repeat(40));
  const unread = [first, second];
  const mailboxHistoryBytes = Math.max(
    Buffer.byteLength(JSON.stringify([carrier(first)])),
    Buffer.byteLength(JSON.stringify([carrier(second)]))
  );
  const f = fixture({ cutAt: 1503, entries: unread });
  const result = await f.checked({ ...unfiltered, mailboxHistoryBytes });

  expect(result).toEqual({
    entries: unread.map(({ t, message }) => ({ end: t, message })),
    damage: undefined,
  });
  expect(f.ranges("carrier")).toEqual([
    [4, 1503],
    [4, 503],
    [504, 1003],
    [1004, 1503],
  ]);
  expect(f.ranges("inventory")).toEqual([]);
  expect(f.ranges("routes", true)).toEqual([
    [4, 1503],
    [504, 1503],
  ]);
});

test("a later route edit refuses reconstruction at the original damaged commit", async () => {
  const evidence = {
    cutAt: 4004,
    entries: denseHistory().entries,
    routeEdits: [route("next-window", address, 4003, false), route("next-window", address, 4004)],
  };
  for (const options of [undefined, unfiltered]) {
    const f = fixture(evidence);
    const checkPrefix = (through: number) =>
      f.run((service) => servedPrefix(service, from, through, f.cut, subscriber), options);
    expect(await checkPrefix(503)).toEqual({
      entries: [
        { message: mail(4, "begin").message, end: 4 },
        { message: mail(503, "window-end").message, end: 503 },
      ],
      boundary: true,
    });
    f.requests.length = 0;
    await expect(checkPrefix(4004)).rejects.toMatchObject({
      _tag: "LedgerError",
      message:
        "The complete mailbox group at t=504 could not be established; nothing was acknowledged.",
    });
    if (options === unfiltered)
      expect(f.ranges("routes")).toEqual([
        [4, 4003],
        [4004, 4004],
      ]);
  }
});

test("a fresh scan sees a malformed later batch and refuses without retrying its original windows", async () => {
  let malformed = false;
  const f = fixture({
    cutAt: 4504,
    entries: [mail(503, "valid-first"), mail(4504, "valid-last")],
    override: ({ kind, start, stop }) =>
      malformed && kind === "carrier" && start === 4004 && stop === 4504
        ? new Response('["FIXTURE-RESPONSE-MUST-STAY-HIDDEN",]')
        : undefined,
  });
  const readTwice = f.run((service) => {
    const read = service.readAt(from, f.cut);
    return Effect.gen(function* () {
      const initial = yield* read;
      expect(initial.entries.map(({ message }) => message.id)).toEqual([
        "valid-first",
        "valid-last",
      ]);
      expect(initial.next).toBe(4504);
      malformed = true;
      f.requests.length = 0;
      return yield* read;
    });
  }, unfiltered);
  await expect(readTwice).rejects.toMatchObject({
    _tag: "LedgerError",
    message: "Fluree returned an invalid response.",
  });
  expect(f.ranges("carrier")).toEqual([
    [4, 4003],
    [4004, 4504],
  ]);
});
