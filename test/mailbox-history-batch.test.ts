import { expect, test } from "bun:test";
import { Effect, Exit, Fiber, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Message, Presence } from "../src/domain.ts";
import { layerFluree } from "../src/Fluree.ts";
import { type HistoryKind, makeRequestSummary } from "../src/fluree-request-summary.ts";
import { Ledger, messageIri, type NativeIndex } from "../src/Ledger.ts";
import { readMailboxSlice, servedPrefix } from "../src/mailbox-read.ts";
import { advancingWakeReader } from "../src/native-wake.ts";
import type { Pin } from "../src/Query.ts";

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

type Carrier = readonly [string, string, number];
const carrier = ({ t, message }: Stored): Carrier => [
  messageIri(message.id),
  JSON.stringify(message),
  t,
];

type Route = readonly [string, string, string, number, boolean, string];
interface HistoryRequest {
  readonly kind:
    | "carrier"
    | "signed"
    | "inventory"
    | "types"
    | "routes"
    | "candidates"
    | "changes"
    | "window"
    | "guarded";
  readonly start: number;
  readonly stop: number;
  readonly values: string | undefined;
  readonly payload: string;
  readonly guardAfter: number | undefined;
}

const historyKinds = new Map<string, HistoryRequest["kind"]>([
  ['["?m","?json","?t"]', "carrier"],
  ['["?m","?json","?t","?op"]', "signed"],
  ['["?m","?t"]', "inventory"],
  ['["?m","?t","?op"]', "types"],
  ['["?m","?p","?value","?t","?op","?datatype"]', "routes"],
  ['["?m","?p","?value","?t","?op","?datatype","?isType"]', "candidates"],
  ['["?m","?p","?value","?t","?op","?datatype","?isType","?json"]', "window"],
  ['["?m","?p","?value","?t","?op","?datatype","?isType","?json","?guardM"]', "guarded"],
]);

interface ProviderFixture {
  readonly cutAt: number;
  readonly entries: ReadonlyArray<Stored>;
  readonly routeEdits?: ReadonlyArray<Route>;
  readonly carrierRetractions?: ReadonlyArray<Stored>;
  readonly visible?: (entry: Stored, query: HistoryRequest) => boolean;
  readonly routeVisible?: (row: Route, query: HistoryRequest) => boolean;
  readonly override?: (
    query: HistoryRequest,
    signal: AbortSignal
  ) => Response | Promise<Response | undefined> | undefined;
}

const route = (id: string, value: string, t: number, asserted = true): Route => [
  messageIri(id),
  "bus:to",
  value,
  t,
  asserted,
  "xsd:string",
];

const fixture = ({
  cutAt,
  entries,
  routeEdits = [],
  carrierRetractions = [],
  visible,
  routeVisible,
  override,
}: ProviderFixture) => {
  const requests: Array<HistoryRequest> = [];
  const cut = { head: cutAt, incarnation };
  const current = { ...cut };
  const trace: Array<string> = [];
  const url = "http://mailbox-history-fixture.invalid";
  const ledgerName = "history:main";
  const routes = entries.flatMap(({ t, message }): Array<Route> => {
    const subject = messageIri(message.id);
    return [
      [subject, "bus:id", message.id, t, true, "xsd:string"],
      [subject, "bus:from", message.from, t, true, "xsd:string"],
      ...message.to.map((to) => route(message.id, to, t)),
    ];
  });
  routes.push(...routeEdits);
  const transport = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request =
      input instanceof Request ? new Request(input, init) : new Request(String(input), init);
    const target = new URL(request.url);
    if (target.origin !== url) throw new Error("Unexpected fixture origin.");
    if (target.pathname.startsWith("/v1/fluree/info/")) {
      trace.push("info");
      return Response.json({ ledger: { t: current.head } });
    }
    if (target.pathname.startsWith("/v1/fluree/show/")) {
      trace.push("show");
      return Response.json({ id: current.incarnation });
    }
    if (target.pathname !== "/v1/fluree/query") return new Response(null, { status: 404 });
    const payload = await request.text();
    const body: unknown = JSON.parse(payload);
    if (
      typeof body !== "object" ||
      body === null ||
      !("from" in body) ||
      !("to" in body) ||
      typeof body.from !== "string" ||
      typeof body.to !== "string"
    )
      return new Response(null, { status: 400 });
    const start = Number(body.from.match(/@t:(\d+)$/)?.[1]);
    const stop = Number(body.to.match(/@t:(\d+)$/)?.[1]);
    const values = "values" in body ? JSON.stringify(body.values) : undefined;
    const kind =
      "select" in body
        ? historyKinds.get(JSON.stringify(body.select))
        : "selectDistinct" in body && JSON.stringify(body.selectDistinct) === '["?m","?t"]'
          ? "changes"
          : undefined;
    if (kind === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(stop))
      return new Response(null, { status: 400 });
    const guardAfter =
      kind === "guarded" ? Number(payload.match(/\(> \?t (\d+)\)/)?.[1]) : undefined;
    if (guardAfter !== undefined && !Number.isSafeInteger(guardAfter))
      return new Response(null, { status: 400 });
    const query: HistoryRequest = { kind, start, stop, values, payload, guardAfter };
    trace.push(kind);
    requests.push(query);
    const overridden = await override?.(query, init?.signal ?? request.signal);
    if (overridden !== undefined) return overridden;
    const within = (t: number) => t >= start && t <= stop;
    const bound = (subject: string) =>
      values === undefined || values.includes(JSON.stringify(subject));
    const inRange = (entry: Stored) => within(entry.t) && (visible?.(entry, query) ?? true);
    const selected = entries.filter(inRange);
    const routing = () =>
      routes.filter((row) => within(row[3]) && (routeVisible?.(row, query) ?? true));
    const changed = (after: number) => {
      const distinct = new Map<string, readonly [string, number]>();
      for (const [subject, , , t] of routing()) {
        if (t > after) distinct.set(JSON.stringify([subject, t]), [subject, t]);
      }
      return [...distinct.values()];
    };
    const signed = () =>
      [
        ...selected.map((entry): readonly [...Carrier, boolean] => [...carrier(entry), true]),
        ...carrierRetractions
          .filter(inRange)
          .map((entry): readonly [...Carrier, boolean] => [...carrier(entry), false]),
      ].filter(([subject]) => bound(subject));
    switch (kind) {
      case "carrier":
        return Response.json(
          selected.filter(({ message }) => bound(messageIri(message.id))).map(carrier)
        );
      case "signed":
        return Response.json(signed());
      case "inventory":
        return Response.json(selected.map(({ message, t }) => [messageIri(message.id), t]));
      case "types":
        return Response.json(selected.map(({ message, t }) => [messageIri(message.id), t, true]));
      case "routes":
        return Response.json(routing().filter(([subject]) => bound(subject)));
      case "changes":
        return Response.json(changed(start - 1));
      case "candidates":
      case "window":
      case "guarded": {
        const subjects = new Set(selected.map(({ message }) => messageIri(message.id)));
        const candidates = [
          ...selected.map(({ message, t }) => [
            messageIri(message.id),
            "rdf:type",
            "bus:Message",
            t,
            true,
            "@id",
            true,
          ]),
          ...routing()
            .filter(([subject]) => subjects.has(subject))
            .map((row) => [...row, false]),
        ];
        if (kind === "candidates") return Response.json(candidates);
        const rows = [
          ...candidates.map((row) => [...row, null]),
          ...signed().map(([subject, json, t, asserted]) => [
            subject,
            null,
            null,
            t,
            asserted,
            null,
            null,
            json,
          ]),
        ];
        return Response.json(
          guardAfter === undefined
            ? rows
            : [
                ...rows.map((row) => [...row, null]),
                ...changed(guardAfter).map(([subject, t]) => [
                  null,
                  null,
                  null,
                  t,
                  null,
                  null,
                  null,
                  null,
                  subject,
                ]),
              ]
        );
      }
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
  const run = <A, E>(
    program: (service: Ledger["Service"]) => Effect.Effect<A, E>,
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
    trace,
    current,
    cut,
    run,
    checked: (options?: Parameters<typeof layerFluree>[1]) =>
      run((service) => readMailboxSlice(service, from, cut, subscriber), options),
    historyRequests: () => requests.map(({ payload }) => payload).sort(),
    ranges: (kind: HistoryRequest["kind"], selective = false) =>
      requests
        .filter((request) => request.kind === kind && (request.values !== undefined) === selective)
        .map(({ start, stop }) => [start, stop]),
    carrierRanges: () =>
      requests
        .filter(
          ({ kind }) =>
            kind === "carrier" || kind === "signed" || kind === "window" || kind === "guarded"
        )
        .map(({ start, stop }) => [start, stop]),
    guardRanges: () =>
      requests.flatMap(({ kind, start, stop, guardAfter }) => {
        if (kind === "changes") return [[start, stop]];
        if (guardAfter === undefined) return [];
        return [[Math.max(start, guardAfter + 1), stop]];
      }),
  };
};

test.each(["carrier", "candidates"])(
  "a temporary replacement during the faster %s scan refuses the mailbox",
  async (first) => {
    const parked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const visible = mail(5, "visible");
    const missing = mail(4, "damaged");
    let restored = false;
    const f = fixture({
      cutAt: 5,
      entries: first === "carrier" ? [visible] : [missing, visible],
      // At the original ledger t=4 lacks its carrier. The replacement hides its type too.
      visible: (entry, query) => entry !== missing || (restored && query.kind === "candidates"),
      override: async ({ kind }) => {
        if (restored) return undefined;
        if (kind !== first) {
          parked.resolve();
          await release.promise;
          return undefined;
        }
        await parked.promise;
        // Both versions have the same type and route for the message at t=5.
        f.current.incarnation = "other";
        if (first === "carrier")
          return Response.json([carrier(mail(5, "visible", address, "altered"))]);
        return undefined;
      },
    });
    const restore = Effect.sync(() => {
      f.current.incarnation = incarnation;
      restored = true;
      release.resolve();
    });
    try {
      await f.run((service) =>
        Effect.gen(function* () {
          const guarded: Ledger["Service"] = {
            ...service,
            readAt:
              first === "carrier"
                ? (start, cut) => service.readAt(start, cut).pipe(Effect.ensuring(restore))
                : service.readAt,
            mailboxCandidatesAt:
              first === "candidates"
                ? (start, cut) =>
                    service.mailboxCandidatesAt(start, cut).pipe(Effect.ensuring(restore))
                : service.mailboxCandidatesAt,
          };
          const error = yield* Effect.flip(readMailboxSlice(guarded, from, f.cut, subscriber));
          expect(error.message).toContain("entry snapshot is unavailable");
          expect(restored).toBe(true);
          expect(yield* readMailboxSlice(service, from, f.cut, subscriber)).toEqual(
            first === "carrier"
              ? { entries: [{ message: visible.message, end: visible.t }], damage: undefined }
              : { entries: [], damage: missing.t }
          );
        })
      );
    } finally {
      parked.resolve();
      release.resolve();
    }
  }
);

test.each(["append", "rollback"])(
  "both mailbox scans validate the original cut during %s",
  async (change) => {
    const visible = mail(5, "visible");
    const f = fixture({
      cutAt: 5,
      entries: [visible],
      override: () => {
        f.current.head = change === "append" ? 6 : 4;
        return undefined;
      },
    });
    if (change === "rollback") {
      await expect(f.checked()).rejects.toThrow("entry snapshot is unavailable");
    } else {
      expect(await f.checked()).toEqual({
        entries: [{ message: visible.message, end: visible.t }],
        damage: undefined,
      });
      expect(f.trace.filter((name) => name === "info")).toHaveLength(4);
      expect(f.ranges("carrier")).toEqual([[4, 5]]);
      expect(f.ranges("candidates")).toEqual([[4, 5]]);
    }
  }
);

test.each(["carrier", "candidates"])(
  "a failed %s request cancels the other mailbox request before returning",
  async (failed) => {
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Response>();
    let cancelled = false;
    const f = fixture({
      cutAt: 5,
      entries: [mail(5, "visible")],
      override: ({ kind }, signal) => {
        if (kind === failed) return started.promise.then(() => new Response(null, { status: 503 }));
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            held.resolve(Response.json([]));
          },
          { once: true }
        );
        started.resolve();
        return held.promise;
      },
    });
    try {
      await f.run((service) =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(readMailboxSlice(service, from, f.cut, subscriber));
          expect(failure.message).toContain("HTTP 503");
          // The sibling must be gone before the enclosing service is released.
          expect(cancelled).toBe(true);
        })
      );
      expect(f.requests.map((request) => request.kind).sort()).toEqual(["candidates", "carrier"]);
      expect(f.trace.filter((name) => name === "info")).toHaveLength(2);
    } finally {
      started.resolve();
      held.resolve(Response.json([]));
    }
  }
);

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

const recording = () => {
  const summary = makeRequestSummary(0, () => 0);
  if (summary === undefined) throw new Error("The fixture window was not created.");
  return summary;
};

const firstBin = (summary: ReturnType<typeof recording>, kind: HistoryKind) =>
  summary.timeline().series.find((series) => series.kind === kind)?.bins[0];

test.each([false, true])(
  "candidate history fits one nonempty window with unrestricted history %p",
  async (unfilteredHistory) => {
    const entries = [mail(4, uid(1)), mail(503, uid(2)), mail(504, uid(3))];
    for (const cutAt of [3, 4, 503, 504]) {
      const requestSummary = recording();
      const options = { unfilteredHistory, requestSummary };
      const f = fixture({ cutAt, entries });
      const slice = await f.checked(options);
      const visible = entries.filter(({ t }) => t <= cutAt);
      expect(slice).toEqual({
        damage: undefined,
        entries: visible.map(({ t, message }) => ({ end: t, message })),
      });
      const combined = cutAt > from && cutAt <= 503;
      expect(f.ranges("candidates")).toEqual(combined ? [[4, cutAt]] : []);
      expect(firstBin(requestSummary, "candidate_events")).toEqual(
        combined ? [1, 1, 0, 0, 0, 1, 0, 0] : undefined
      );
      if (cutAt === 503) {
        const plain = fixture({ cutAt, entries });
        expect(await plain.checked({ unfilteredHistory })).toEqual(slice);
        expect(plain.historyRequests()).toEqual(f.historyRequests());
      }
      const split =
        cutAt === 504
          ? unfilteredHistory
            ? [[4, 504]]
            : [
                [4, 503],
                [504, 504],
              ]
          : [];
      expect(f.ranges("types")).toEqual(split);
      expect(f.ranges("carrier")).toEqual(combined ? [[4, cutAt]] : split);
      if (cutAt <= 503) {
        expect(f.ranges("routes", true)).toEqual([]);
        expect(f.ranges("routes")).toEqual([]);
      }
    }
  }
);

test("only a combined response over the byte cap falls back to exact projections", async () => {
  const first = mail(5, uid(1));
  const mib = new Uint8Array(1024 * 1024).fill(32);
  const f = fixture({
    cutAt: 503,
    entries: [first],
    override: ({ kind }) => {
      if (kind !== "candidates") return;
      let chunks = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (chunks++ < 32) {
              controller.enqueue(mib);
            } else {
              controller.enqueue(new Uint8Array([91, 93])); // Complete JSON after 32 MiB of spaces.
              controller.close();
            }
          },
        })
      );
    },
  });

  const requestSummary = recording();
  expect(await f.checked({ requestSummary })).toEqual({
    entries: [{ message: first.message, end: first.t }],
    damage: undefined,
  });
  expect(f.ranges("carrier")).toEqual([[4, 503]]);
  expect(
    f.requests
      .filter(({ kind }) => kind !== "carrier")
      .map(({ kind, start, stop }) => [kind, start, stop])
  ).toEqual([
    ["candidates", 4, 503],
    ["types", 4, 503],
    ["routes", 4, 503],
  ]);
  expect(f.ranges("routes", true)).toEqual([[4, 503]]);
  expect(firstBin(requestSummary, "candidate_events")).toEqual([1, 1, 0, 0, 0, 0, 1, 0]);
  for (const kind of ["candidate_types", "targeted_routes"] as const) {
    expect(firstBin(requestSummary, kind)).toEqual([1, 1, 0, 0, 0, 1, 0, 0]);
  }
  expect(
    requestSummary.snapshot().requests.filter((row) => row.operation === "mailbox_history")
  ).toMatchObject([{ cut: "below_observed_head", started: 4, successfulHeaders: 4 }]);
});

test.each([
  {
    name: "HTTP failure",
    body: undefined,
    status: 507,
    error: "Fluree request failed (HTTP 507).",
  },
  { name: "invalid JSON", body: "[[", status: 200 },
  {
    name: "valid type followed by a malformed route",
    body: JSON.stringify([
      ["urn:m", "rdf:type", "bus:Message", 5, true, "@id", true],
      ["urn:m", "bus:to", "inbox", 5, true, "xsd:string"],
    ]),
    status: 200,
  },
  {
    name: "missing tag",
    body: JSON.stringify([["urn:m", "bus:to", "inbox", 5, true, "xsd:string"]]),
    status: 200,
  },
  {
    name: "false tag",
    body: JSON.stringify([["urn:m", "rdf:type", "bus:Message", 5, true, "@id", false]]),
    status: 200,
  },
  {
    name: "literal with the type spelling",
    body: JSON.stringify([["urn:m", "rdf:type", "bus:Message", 5, true, "xsd:string", true]]),
    status: 200,
  },
  {
    name: "type tag on a route",
    body: JSON.stringify([["urn:m", "bus:to", "inbox", 5, true, "xsd:string", true]]),
    status: 200,
  },
  {
    name: "type at the cursor",
    body: JSON.stringify([["urn:m", "rdf:type", "bus:Message", 3, true, "@id", true]]),
    status: 200,
  },
  {
    name: "route past the cut",
    body: JSON.stringify([["urn:m", "bus:to", "inbox", 504, true, "xsd:string", false]]),
    status: 200,
  },
  {
    name: "fractional time",
    body: JSON.stringify([["urn:m", "rdf:type", "bus:Message", 5.5, true, "@id", true]]),
    status: 200,
  },
])("a combined $name refuses the scan without fallback", async ({ body, status, error }) => {
  const f = fixture({
    cutAt: 503,
    entries: [mail(5, uid(1))],
    override: ({ kind }) => (kind === "candidates" ? new Response(body, { status }) : undefined),
  });
  const requestSummary = recording();
  await expect(f.checked({ requestSummary })).rejects.toMatchObject({
    _tag: "LedgerError",
    message: error ?? "Fluree returned an invalid response.",
  });
  expect(f.requests.filter(({ kind }) => kind !== "carrier").map(({ kind }) => kind)).toEqual([
    "candidates",
  ]);
  // The transport scope covers the JSON body. Tuple validation happens after it closes.
  const refused = status !== 200;
  const failed = refused || body === "[[";
  expect(firstBin(requestSummary, "candidate_events")).toEqual([
    1,
    +!refused,
    +refused,
    0,
    0,
    +!failed,
    +failed,
    0,
  ]);
});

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
  const requestSummary = recording();
  const expected = {
    entries: unread.map(({ t, message }) => ({ end: t, message })),
    damage: undefined,
  };
  expect(await stock.checked()).toEqual(expected);
  expect(await batched.checked({ ...unfiltered, requestSummary })).toEqual(expected);
  for (const kind of ["carrier", "types", "routes"] as const) {
    expect(stock.ranges(kind)).toHaveLength(9);
    expect(batched.ranges(kind)).toEqual([
      [4, 4003],
      [4004, 4004],
    ]);
  }
  expect(firstBin(requestSummary, "candidate_routes")).toEqual([2, 2, 0, 0, 0, 2, 0, 0]);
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
  const options = { ...unfiltered, mailboxHistoryBytes };
  const result = await f.checked(options);
  const requestsWithoutSummary = f.historyRequests();
  f.requests.length = 0;
  const requestSummary = recording();
  expect(await f.checked({ ...options, requestSummary })).toEqual(result);
  expect(f.historyRequests()).toEqual(requestsWithoutSummary);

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
  expect(firstBin(requestSummary, "carriers")).toEqual([4, 4, 0, 0, 0, 3, 1, 0]);
  expect(firstBin(requestSummary, "candidate_types")).toEqual([1, 1, 0, 0, 0, 1, 0, 0]);
  expect(firstBin(requestSummary, "targeted_routes")).toEqual([2, 2, 0, 0, 0, 2, 0, 0]);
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

const uid = (n: number) => "00000000-0000-7000-8000-" + n.toString().padStart(12, "0");
const wake = (service: Ledger["Service"], budget = 512 * 1024) => {
  const guard = service.mailboxRouteSubjectsAt;
  const window = service.mailboxWindowAt;
  if (guard === undefined || window === undefined)
    throw new Error("Missing unrestricted history projections");
  const control = { fork: 0, refuse: 0, noCid: 0, borrowed: 0, indexVersion: 0 };
  const cid = (head: number) => (head === control.fork ? "fork-" : "base-") + head;
  const indexes = new WeakMap<Pin, NativeIndex>();
  const reader = advancingWakeReader(
    Ledger.of({
      ...service,
      nativeCommitFor: ({ head }) => (head === control.noCid ? undefined : cid(head)),
      nativeIndexFor: (cut) => indexes.get(cut),
      mailboxWindowAt: (start, cut, guardAfter) =>
        cut.head === control.borrowed ? Effect.succeed(undefined) : window(start, cut, guardAfter),
      readAt: (start, cut, signed) =>
        service
          .readAt(start, cut, signed)
          .pipe(
            Effect.map((slice) =>
              cut.head === control.borrowed
                ? { entries: slice.entries, next: slice.next, borrowedPresence: true as const }
                : slice
            )
          ),
    }),
    guard,
    ({ head }, id) => Effect.succeed(head !== control.refuse && cid(head) === id),
    budget
  );
  return {
    control,
    check: (head: number, target = address, key = "standing", indexedThrough = head) => {
      const cut = { incarnation, head };
      indexes.set(cut, {
        through: indexedThrough,
        id: `index-${indexedThrough}-${control.indexVersion}`,
      });
      return reader.wake(
        { subscriber: { ...subscriber, address: target }, position: from, cut },
        key
      );
    },
  };
};

test.each(["assertions", "a retraction"] as const)(
  "a short unrestricted scan uses one projection with %s",
  async (evidence) => {
    const retracted = evidence === "a retraction";
    const old = mail(2, uid(1));
    const queued = mail(503, uid(2));
    const sibling = mail(503, uid(3), "other/sibling");
    const f = fixture({
      cutAt: 503,
      entries: [old, queued, sibling],
      carrierRetractions: retracted ? [{ ...old, t: 502 }] : [],
    });
    await f.run(
      (service) =>
        Effect.gen(function* () {
          const { check } = wake(service);
          const expected = [[503, queued.message.id]];
          const scan = () =>
            check(503).pipe(
              Effect.map((entries) => entries.map(({ end, message }) => [end, message.id]))
            );
          expect(yield* scan()).toEqual(expected);
          expect(f.requests.map(({ kind, start, stop }) => [kind, start, stop])).toEqual([
            ["window", 4, 503],
          ]);
          f.requests.length = 0;
          expect(yield* scan()).toEqual(expected);
          expect(f.ranges("window")).toEqual(retracted ? [[4, 503]] : []);
          expect(f.requests).toHaveLength(retracted ? 1 : 0);
        }),
      unfiltered
    );
  }
);

test("a new index root at the same commit and coverage invalidates an empty inbox", async () => {
  let rebuilt = false;
  const f = fixture({
    cutAt: 503,
    entries: [mail(9, uid(1), "other/sibling")],
    routeVisible: ([, predicate]) => !rebuilt || predicate !== "bus:to",
  });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check, control } = wake(service);
        expect(yield* check(503)).toEqual([]);
        f.requests.length = 0;
        expect(yield* check(503)).toEqual([]);
        expect(f.requests).toHaveLength(0);

        rebuilt = true;
        control.indexVersion++;
        expect((yield* Effect.flip(check(503))).message).toContain("t=9 ");
        expect((yield* readMailboxSlice(service, from, f.cut, subscriber)).damage).toBe(9);
      }),
    unfiltered
  );
});

test("an overflowing unrestricted window uses the bounded independent projections", async () => {
  const first = mail(5, uid(1));
  const mailboxHistoryBytes = Buffer.byteLength(JSON.stringify([[...carrier(first), true]]));
  const f = fixture({ cutAt: 503, entries: [first] });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check } = wake(service);
        expect((yield* check(503)).map(({ end, message }) => [end, message.id])).toEqual([
          [first.t, first.message.id],
        ]);
        for (const kind of ["window", "signed", "candidates"] as const)
          expect(f.ranges(kind)).toEqual([[4, 503]]);
        expect(f.ranges("carrier")).toEqual([]);
        expect(f.ranges("inventory")).toEqual([]);
      }),
    { ...unfiltered, mailboxHistoryBytes }
  );
});

test("an equal route on the highest sibling breaks the proof after two advances, even from an empty inbox", async () => {
  for (const withMail of [false, true]) {
    const f = fixture({
      cutAt: 1006,
      entries: [mail(8, uid(80), "other/recipient"), ...(withMail ? [mail(9, uid(10))] : [])],
      routeEdits: [
        route(uid(80), "other/recipient", 1005, false),
        route(uid(80), "other/recipient", 1006),
      ],
    });
    await f.run(
      (service) =>
        Effect.gen(function* () {
          const { check } = wake(service);
          for (const at of [502, 504, 1004])
            expect((yield* check(at)).length).toBe(Number(withMail));
          expect(f.carrierRanges()).toEqual([
            [4, 502],
            [4, 504],
            [504, 1004],
          ]);
          f.requests.length = 0;
          const error = yield* Effect.flip(check(1006));
          expect(error.message).toContain("t=8 ");
          expect(f.carrierRanges()).toContainEqual([4, 1006]);
          expect(f.guardRanges()).toEqual([[1005, 1006]]);
          const oracle = yield* readMailboxSlice(service, from, f.cut, subscriber);
          expect(oracle.damage).toBe(8);
        }),
      unfiltered
    );
  }
});

test("a lower ID in the open window replays only that window and protects it once closed", async () => {
  const f = fixture({
    cutAt: 1004,
    entries: [mail(8, uid(10)), mail(950, uid(90), "other/sibling"), mail(1003, uid(80))],
    routeEdits: [route(uid(90), "other/sibling", 1004, false)],
  });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check } = wake(service);
        expect((yield* check(1002)).map((entry) => entry.end)).toEqual([8]);
        f.requests.length = 0;
        expect((yield* check(1003)).map((entry) => entry.end)).toEqual([8, 1003]);
        expect(f.carrierRanges()).toEqual([[504, 1003]]);

        f.requests.length = 0;
        expect((yield* Effect.flip(check(1004))).message).toContain("t=950 ");
        expect(f.carrierRanges()).toContainEqual([4, 1004]);
        expect(f.guardRanges()).toEqual([[1004, 1004]]);
        expect((yield* readMailboxSlice(service, from, f.cut, subscriber)).damage).toBe(950);
      }),
    unfiltered
  );
});

test("a window replay includes early stray routes and excludes closed windows from a new type's proof", async () => {
  for (const stray of [503, 1000]) {
    const f = fixture({
      cutAt: 1002,
      entries: [mail(8, uid(1)), mail(1002, uid(2))],
      routeEdits: [route(uid(2), "other/stray", stray)],
    });
    await f.run(
      (service) =>
        Effect.gen(function* () {
          const { check } = wake(service);
          yield* check(1001);
          f.requests.length = 0;
          if (stray === 1000)
            expect((yield* Effect.flip(check(1002))).message).toContain("t=1002 ");
          else expect((yield* check(1002)).map((entry) => entry.end)).toEqual([8, 1002]);
          expect(f.carrierRanges()).toEqual([[504, 1002]]);
          expect((yield* readMailboxSlice(service, from, f.cut, subscriber)).damage).toBe(
            stray === 1000 ? 1002 : undefined
          );
        }),
      unfiltered
    );
  }
});

test("a changed ancestry, missing CID, substituted carrier or large gap starts at the original receipt", async () => {
  const f = fixture({ cutAt: 2000, entries: [mail(8, uid(1))] });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check, control } = wake(service);
        const scan = (head: number, key = "standing") =>
          Effect.gen(function* () {
            expect((yield* check(head, address, key)).map(({ end }) => end)).toEqual([8]);
          });
        const fromReceipt = (head: number, key?: string) =>
          Effect.gen(function* () {
            f.requests.length = 0;
            yield* scan(head, key);
            expect(f.carrierRanges()).toContainEqual([4, head]);
          });
        yield* fromReceipt(504);
        expect(f.ranges("signed")).toEqual([[4, 504]]);
        control.fork = 504;
        yield* fromReceipt(505);
        control.borrowed = 506;
        yield* scan(506);
        yield* fromReceipt(506);
        control.borrowed = 0;
        yield* fromReceipt(507);
        control.noCid = 508;
        yield* fromReceipt(508);
        yield* fromReceipt(509);
        yield* fromReceipt(1010);
        yield* fromReceipt(1011, "new subscription");
      }),
    unfiltered
  );
});

test.each(["carrier retraction", "overflow during catch-up"] as const)(
  "%s cannot hide damage to a previously verified sibling",
  async (fault) => {
    const sibling = mail(9, uid(2), "other/sibling");
    const retraction = fault === "carrier retraction";
    let advanced = false;
    const f = fixture({
      cutAt: 505,
      entries: [sibling, mail(505, uid(3))],
      carrierRetractions: retraction ? [{ ...sibling, t: 505 }] : [],
      // A reread after publication no longer has a carrier for the earlier type.
      visible: ({ t }, { kind }) =>
        !(advanced && retraction && t === 9 && (kind === "carrier" || kind === "signed")),
      routeEdits: retraction ? [] : [route(sibling.message.id, "other/sibling", 504, false)],
      // A separate guard could run before the edit appeared in the published view.
      routeVisible: ([, , , t], { kind }) => t !== 504 || (advanced && kind !== "changes"),
      override: ({ kind }) =>
        !retraction && kind === "guarded" ? new Response(" ".repeat(4097)) : undefined,
    });
    await f.run(
      (service) =>
        Effect.gen(function* () {
          const { check } = wake(service);
          f.current.head = 504;
          expect(yield* check(504, address, "standing", 503)).toEqual([]);
          advanced = true;
          f.current.head = 505;
          f.requests.length = 0;
          expect((yield* Effect.flip(check(505, address, "standing", 503))).message).toContain(
            "t=9 "
          );
          expect(f.ranges("guarded")).toEqual([[504, 505]]);
          expect(f.carrierRanges()).toContainEqual([4, 505]);
          expect((yield* readMailboxSlice(service, from, f.cut, subscriber)).damage).toBe(9);
        }),
      { ...unfiltered, mailboxHistoryBytes: 4096 }
    );
  }
);

test("a failed final confirmation cannot install progress and eviction is bounded across inboxes", async () => {
  const second = "claude/other";
  const f = fixture({ cutAt: 506, entries: [mail(8, uid(1)), mail(9, uid(2), second)] });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check, control } = wake(service, 400);
        expect((yield* check(504)).map(({ end }) => end)).toEqual([8]);
        f.requests.length = 0;
        expect((yield* check(504)).map(({ end }) => end)).toEqual([8]);
        expect(f.requests).toHaveLength(0);
        control.refuse = 505;
        expect((yield* Effect.flip(check(505))).message).toContain("could not be confirmed");
        control.refuse = 0;
        expect((yield* check(505)).map(({ end }) => end)).toEqual([8]);
        expect(f.guardRanges()).toEqual([[505, 505]]);
        expect(f.carrierRanges()).toContainEqual([4, 505]);
        f.requests.length = 0;
        expect((yield* check(505, second)).map(({ end }) => end)).toEqual([9]);
        expect(f.carrierRanges()).toEqual([[4, 505]]);
        f.requests.length = 0;
        expect((yield* check(505, second)).map(({ end }) => end)).toEqual([9]);
        expect(f.requests).toHaveLength(0);
        expect((yield* check(505)).map(({ end }) => end)).toEqual([8]);
        expect(f.carrierRanges()).toEqual([[4, 505]]);
      }),
    unfiltered
  );
});

test("a type after the boundary cannot take routing from its subject in a closed window", async () => {
  const late = mail(504, uid(2));
  const subject = messageIri(late.message.id);
  const f = fixture({
    cutAt: 504,
    entries: [mail(8, uid(1)), late],
    // Preserve the late type event. Its only route assertions were in the closed window.
    routeVisible: ([, , , t]) => t !== 504,
    routeEdits: [
      [subject, "bus:id", late.message.id, 503, true, "xsd:string"],
      [subject, "bus:from", late.message.from, 503, true, "xsd:string"],
      route(late.message.id, address, 503),
    ],
  });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check } = wake(service);
        yield* check(503);
        f.requests.length = 0;
        expect((yield* Effect.flip(check(504))).message).toContain("t=504 ");
        expect(f.carrierRanges()).toEqual([[504, 504]]);
        expect((yield* readMailboxSlice(service, from, f.cut, subscriber)).damage).toBe(504);
      }),
    unfiltered
  );
});

test.each(["malformed", "interrupted"] as const)(
  "after a %s guard the retry checks the original index boundary",
  async (failure) => {
    const sibling = mail(9, uid(2), "other/sibling");
    let caughtUp = false;
    let failGuard = true;
    let bodyCancelled = false;
    const stalled = Promise.withResolvers<void>();
    const f = fixture({
      cutAt: 505,
      entries: [mail(8, uid(1)), sibling],
      // The previous visit had reached t=504 with the index still through t=503.
      // Only its closed sibling's route changes at t=504. No new type can reveal that edit.
      routeEdits: [route(sibling.message.id, "other/sibling", 504, false)],
      routeVisible: ([, , , t]) => t !== 504 || caughtUp,
      override: ({ kind }) => {
        if (!failGuard || (kind !== "changes" && kind !== "guarded")) return;
        if (failure === "malformed") return new Response("[[");
        let sent = false;
        return new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (!sent) {
                  sent = true;
                  controller.enqueue(new Uint8Array([91]));
                  return;
                }
                stalled.resolve();
                return new Promise<void>(() => {});
              },
              cancel() {
                bodyCancelled = true;
              },
            },
            { highWaterMark: 0 }
          )
        );
      },
    });
    await f.run(
      (service) =>
        Effect.gen(function* () {
          const { check } = wake(service);
          f.current.head = 504;
          expect((yield* check(504, address, "standing", 503)).map(({ end }) => end)).toEqual([8]);
          expect(f.ranges("signed")).toEqual([[4, 504]]);
          f.current.head = 505;
          caughtUp = true;
          f.requests.length = 0;

          if (failure === "malformed") {
            expect((yield* Effect.flip(check(505))).message).toBe(
              "Fluree returned an invalid response."
            );
          } else {
            const fiber = yield* Effect.forkChild(check(505));
            const readingBody = yield* Effect.raceFirst(
              Effect.promise(() => stalled.promise).pipe(Effect.as(true)),
              Fiber.await(fiber).pipe(Effect.as(false))
            ).pipe(
              Effect.timeoutOrElse({ duration: "3 seconds", orElse: () => Effect.succeed(false) })
            );
            yield* Fiber.interrupt(fiber);
            expect(readingBody).toBe(true);
            expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
            expect(bodyCancelled).toBe(true);
          }
          expect(f.guardRanges()).toEqual([[504, 505]]);
          expect(f.requests).toHaveLength(1);

          failGuard = false;
          const error = yield* Effect.flip(check(505));
          expect(error.message).toContain("t=9 ");
          expect(f.guardRanges()).toEqual([
            [504, 505],
            [504, 505],
          ]);
          expect(f.carrierRanges()).toContainEqual([4, 505]);
          expect((yield* readMailboxSlice(service, from, f.cut, subscriber)).damage).toBe(9);
        }),
      unfiltered
    );
  }
);
