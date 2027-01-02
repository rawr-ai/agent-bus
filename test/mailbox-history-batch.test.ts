import { expect, test } from "bun:test";
import { Message, Presence } from "@agent-bus/protocol/messages";
import {
  Ledger,
  type MailboxHistorySource,
  type Pin,
  StoreOpening,
} from "@agent-bus/store/contract";
import { DeadlineLog, withRequestOrigin } from "@agent-bus/store/observation";
import {
  type HistoryKind,
  makeRequestSummary,
} from "@agent-bus/store/providers/fluree/request-summary";
import { Deferred, Effect, Fiber, Layer, Tracer } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { openFluree } from "../resources/store/providers/fluree/adapter.ts";
import { makeLedger } from "../services/bus/src/service/middleware/stores.ts";
import { messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import { readMailboxSlice } from "../services/bus/src/service/model/policy/mailbox-read.ts";
import { mailboxFactOf } from "../services/bus/src/service/model/policy/mailbox-record.ts";
import { scanWake } from "../services/bus/src/service/model/policy/wake-scan.ts";
import {
  mailboxOperations,
  makeMailboxReader,
  servedPrefix,
} from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import { advancingWakeReader } from "../services/bus/src/service/modules/wake/model/policy/index.ts";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import { unavailableQueries } from "./query-observations.ts";

const from = 3;
const recordSpans = (spans: Tracer.NativeSpan[]) =>
  Effect.provideService(
    Tracer.Tracer,
    Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    })
  );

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

const evidenceCarrier = ({ message, t }: Stored) => [
  messageIri(message.id),
  null,
  null,
  t,
  null,
  null,
  null,
  JSON.stringify(message),
];

type Route = readonly [string, string, string, number, boolean, string];
const guardRow = (subject: string, t: number) => [
  null,
  null,
  null,
  t,
  null,
  null,
  null,
  null,
  subject,
];
interface HistoryRequest {
  readonly kind:
    | "batch"
    | "advance"
    | "evidence"
    | "carrier"
    | "inventory"
    | "types"
    | "routes"
    | "candidates"
    | "changes";
  readonly start: number;
  readonly stop: number;
  readonly values: string | undefined;
  readonly payload: string;
}

const historyKinds = new Map<string, HistoryRequest["kind"]>([
  ['["?m","?json","?t"]', "carrier"],
  ['["?m","?p","?value","?t","?op","?datatype","?isType","?json"]', "evidence"],
  ['["?m","?p","?value","?t","?op","?datatype","?isType","?json","?guardM"]', "advance"],
  ['["?m","?t"]', "inventory"],
  ['["?m","?t","?op"]', "types"],
  ['["?m","?p","?value","?t","?op","?datatype"]', "routes"],
  ['["?m","?p","?value","?t","?op","?datatype","?isType"]', "candidates"],
]);

interface ProviderFixture {
  readonly wrap?: (bounded: MailboxHistorySource["bounded"]) => MailboxHistorySource["bounded"];
  readonly cutAt: number;
  readonly entries: ReadonlyArray<Stored>;
  readonly routeEdits?: ReadonlyArray<Route>;
  readonly visible?: (entry: Stored, query: HistoryRequest) => boolean;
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

const fixture = ({ cutAt, entries, routeEdits = [], visible, override, wrap }: ProviderFixture) => {
  const layerFluree = (...args: Parameters<typeof openFluree>) =>
    Layer.effect(Ledger)(
      Effect.map(StoreOpening, (opening) =>
        makeLedger(
          wrap
            ? {
                ...opening,
                history: { ...opening.history, bounded: wrap(opening.history.bounded) },
              }
            : opening
        )
      )
    ).pipe(Layer.provideMerge(openFluree(...args)));
  const requests: Array<HistoryRequest> = [];
  const cut = { head: cutAt, incarnation };
  const current = { ...cut };
  const trace: Array<string> = [];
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
    const projection =
      "select" in body
        ? historyKinds.get(JSON.stringify(body.select))
        : "selectDistinct" in body && JSON.stringify(body.selectDistinct) === '["?m","?t"]'
          ? "changes"
          : undefined;
    const kind = projection === "routes" && payload.includes("#Message>") ? "batch" : projection;
    if (kind === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(stop))
      return new Response(null, { status: 400 });
    const query: HistoryRequest = { kind, start, stop, values, payload };
    trace.push(kind);
    requests.push(query);
    const overridden = await override?.(query, init?.signal ?? request.signal);
    if (overridden !== undefined) return overridden;
    const within = (t: number) => t >= start && t <= stop;
    const bound = (subject: string) =>
      values === undefined || values.includes(JSON.stringify(subject));
    const selected = entries.filter(
      (entry) => within(entry.t) && (visible?.(entry, query) ?? true)
    );
    // Each fixture message contributes one distinct subject/commit, independently of its routes.
    const changes = () => [
      ...selected.map(({ message, t }) => [messageIri(message.id), t] as const),
      ...routeEdits
        .filter(([, , , t]) => within(t))
        .map(([subject, , , t]) => [subject, t] as const),
    ];
    switch (kind) {
      case "carrier":
        return Response.json(
          selected.filter(({ message }) => bound(messageIri(message.id))).map(carrier)
        );
      case "inventory":
        return Response.json(selected.map(({ message, t }) => [messageIri(message.id), t]));
      case "types":
        return Response.json(selected.map(({ message, t }) => [messageIri(message.id), t, true]));
      case "batch":
        return Response.json([
          ...selected.flatMap(({ message, t }) => [
            [messageIri(message.id), "rdf:type", "bus:Message", t, true, "@id"],
            [messageIri(message.id), "bus:json", JSON.stringify(message), t, true, "xsd:string"],
          ]),
          ...[...routing, ...routeEdits].filter(([, , , t]) => within(t)),
        ]);
      case "routes":
        return Response.json(
          [...routing, ...routeEdits].filter(([subject, , , t]) => within(t) && bound(subject))
        );
      case "changes":
        return Response.json(changes());
      case "advance":
      case "evidence":
      case "candidates": {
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
          ...[...routing, ...routeEdits]
            .filter(([subject, , , t]) => within(t) && subjects.has(subject))
            .map((row) => [...row, false]),
        ];
        if (kind === "candidates") return Response.json(candidates);
        const evidence = [
          ...candidates.map((row) => [...row, null]),
          ...selected.map(evidenceCarrier),
        ];
        if (kind === "evidence") return Response.json(evidence);
        const prior = Number(payload.match(/\(> \?t (\d+)\)/)?.[1]);
        if (!Number.isSafeInteger(prior)) return new Response(null, { status: 400 });
        return Response.json([
          ...evidence.map((row) => [...row, null]),
          ...changes()
            .filter(([, t]) => t > prior)
            .map(([subject, t]) => guardRow(subject, t)),
        ]);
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
    carrierRanges: () =>
      requests
        .filter(
          ({ kind }) =>
            kind === "batch" || kind === "advance" || kind === "evidence" || kind === "carrier"
        )
        .map(({ start, stop }) => [start, stop]),
    ranges: (kind: HistoryRequest["kind"], selective = false) =>
      requests
        .filter((request) => request.kind === kind && (request.values !== undefined) === selective)
        .map(({ start, stop }) => [start, stop]),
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
      wrap: (bounded) => (effect, stage) => {
        const run = bounded(effect, stage);
        return stage === (first === "carrier" ? "carriers" : "candidates")
          ? run.pipe(Effect.ensuring(restore))
          : run;
      },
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
          const error = yield* Effect.flip(readMailboxSlice(service, from, f.cut, subscriber));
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

test.each(["append", "rollback", "replacement"])(
  "both mailbox plans validate the original cut during %s",
  async (change) => {
    const visible = mail(5, "visible");
    for (const unfilteredHistory of [false, true]) {
      const f = fixture({
        cutAt: 5,
        entries: [visible],
        override: () => {
          if (change === "replacement") f.current.incarnation = "replacement";
          else f.current.head = change === "append" ? 6 : 4;
          return undefined;
        },
      });
      const result = f.checked({ unfilteredHistory });
      if (change !== "append") {
        await expect(result).rejects.toThrow("entry snapshot is unavailable");
      } else {
        expect(await result).toEqual({
          entries: [{ message: visible.message, end: visible.t }],
          damage: undefined,
        });
      }
      expect(f.ranges(unfilteredHistory ? "evidence" : "carrier")).toEqual([[4, 5]]);
      if (!unfilteredHistory) expect(f.ranges("candidates")).toEqual([[4, 5]]);
    }
  }
);

test.each(["carrier", "candidates"])(
  "a failed %s request cancels the other mailbox request before returning",
  async (failed) => {
    const spans: Tracer.NativeSpan[] = [];
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Response>();
    let cancelled = false;
    const deadlines: string[] = [];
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
        }).pipe(
          recordSpans(spans),
          Effect.provideService(DeadlineLog, (stage) =>
            Effect.sync(() => {
              deadlines.push(stage);
            })
          )
        )
      );
      expect(deadlines).toEqual([]);
      const interrupted = spans.filter((span) => span.attributes.has("mailbox.request_age"));
      expect(interrupted.map((span) => span.attributes.get("mailbox.interrupted"))).toEqual([
        failed === "carrier" ? "candidate_events" : "carriers",
      ]);
      expect(spans.some((span) => span.attributes.has("mailbox.deadline"))).toBe(false);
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
      const unified = combined && unfilteredHistory;
      expect(f.ranges("evidence")).toEqual(unified ? [[4, cutAt]] : []);
      expect(f.ranges("candidates")).toEqual(combined && !unified ? [[4, cutAt]] : []);
      expect(firstBin(requestSummary, "candidate_events")).toEqual(
        combined || (unfilteredHistory && cutAt === 504) ? [1, 1, 0, 0, 0, 1, 0, 0] : undefined
      );
      if (cutAt === 503) {
        const plain = fixture({ cutAt, entries });
        expect(await plain.checked({ unfilteredHistory })).toEqual(slice);
        expect(plain.historyRequests()).toEqual(f.historyRequests());
      }
      expect(f.ranges("batch")).toEqual(unfilteredHistory && cutAt === 504 ? [[4, 504]] : []);
      const split =
        cutAt === 504 && !unfilteredHistory
          ? [
              [4, 503],
              [504, 504],
            ]
          : [];
      expect(f.ranges("types")).toEqual(split);
      expect(f.ranges("carrier")).toEqual(combined && !unified ? [[4, cutAt]] : split);
      if (cutAt <= 503) {
        expect(f.ranges("routes", true)).toEqual([]);
        expect(f.ranges("routes")).toEqual([]);
      }
    }
  }
);

test("one history response respects the smaller carrier cap and splits only above it", async () => {
  const entry = mail(4, uid(1));
  // A lower carrier cap must not shrink the candidate allowance on fallback.
  const limit = Buffer.byteLength(JSON.stringify([carrier(entry)]));
  const options = { ...unfiltered, mailboxHistoryBytes: limit };
  const empty = fixture({
    cutAt: 4,
    entries: [],
    override: ({ kind }) => (kind === "evidence" ? new Response("[]".padEnd(limit)) : undefined),
  });
  expect(await empty.checked(options)).toEqual({ entries: [], damage: undefined });
  expect(empty.requests.map(({ kind }) => kind)).toEqual(["evidence"]);
  const full = fixture({ cutAt: 4, entries: [entry] });
  expect(await full.checked(options)).toEqual({
    entries: [{ end: 4, message: entry.message }],
    damage: undefined,
  });
  expect(full.ranges("evidence")).toEqual([[4, 4]]);
  expect(full.ranges("candidates")).toEqual([[4, 4]]);
  expect(full.ranges("carrier")).toEqual([[4, 4]]);
});

test("a failed or inconsistent union cannot be retried as a different history", async () => {
  const row = evidenceCarrier(mail(4, uid(1)));
  for (const response of [
    new Response("", { status: 503 }),
    new Response("[["),
    Response.json([[row[0], "bus:to", ...row.slice(2)]]),
    Response.json([[...row.slice(0, 3), 5, ...row.slice(4)]]),
    Response.json([[...row.slice(0, 7), "{"]]),
    Response.json([[row[0], "rdf:type", "bus:Message", 4, true, "@id", true, row[7]]]),
  ]) {
    const f = fixture({
      cutAt: 4,
      entries: [],
      override: ({ kind }) => (kind === "evidence" ? response : undefined),
    });
    await expect(f.checked(unfiltered)).rejects.toMatchObject({ _tag: "LedgerError" });
    expect(f.requests.map(({ kind }) => kind)).toEqual(["evidence"]);
  }
});

test.each([4, 4004])(
  "overflow at %i leaves only the remaining time for both fallback requests",
  async (cutAt) => {
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<Response>();
    const pending = Promise.withResolvers<Response>();
    const waiting = Promise.withResolvers<void>();
    const active = new Set<string>();
    const deadlines: string[] = [];
    const f = fixture({
      cutAt,
      entries: [],
      override: ({ kind, start }, signal) => {
        if (kind === "batch" && start === 4) return;
        if (kind === "evidence" || kind === "batch") {
          started.resolve();
          return first.promise;
        }
        active.add(kind);
        signal.addEventListener("abort", () => active.delete(kind), { once: true });
        if (active.has("carrier") && active.has(cutAt === 4 ? "candidates" : "types"))
          waiting.resolve();
        return pending.promise;
      },
    });
    try {
      await f.run(
        (service) =>
          Effect.gen(function* () {
            const read = service.mailboxEvidenceAt(from, f.cut);
            const fiber = yield* Effect.forkChild(Effect.flip(read));
            yield* Effect.promise(() => started.promise);
            yield* TestClock.adjust("8 seconds");
            first.resolve(new Response("[] "));
            yield* Effect.promise(() => waiting.promise);
            yield* TestClock.adjust("2 seconds");
            expect((yield* Fiber.join(fiber)).message).toBe("Fluree request timed out.");
          }).pipe(
            Effect.provideService(DeadlineLog, (stage) =>
              Effect.sync(() => {
                deadlines.push(stage);
              })
            ),
            Effect.provide(TestClock.layer())
          ),
        { ...unfiltered, mailboxHistoryBytes: 2 }
      );
      expect(deadlines).toEqual(["evidence"]);
      expect(active.size).toBe(0);
    } finally {
      first.resolve(Response.json([]));
      pending.resolve(Response.json([]));
    }
  }
);

const overBudget = () => {
  const mib = new Uint8Array(1024 * 1024).fill(32);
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
};

test("only a combined response over the byte cap falls back to exact projections", async () => {
  const first = mail(5, uid(1));
  const f = fixture({
    cutAt: 503,
    entries: [first],
    override: ({ kind }) => {
      if (kind !== "candidates") return;
      return overBudget();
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

test("one signed request per batch preserves mail at logical and physical boundaries", async () => {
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
    expect(batched.ranges(kind)).toEqual([]);
  }
  expect(batched.requests.map(({ kind, start, stop }) => [kind, start, stop])).toEqual([
    ["batch", 4, 4003],
    ["batch", 4004, 4004],
  ]);
  expect(firstBin(requestSummary, "candidate_events")).toEqual([2, 2, 0, 0, 0, 2, 0, 0]);
});

test.each([false, true])(
  "a type-free later batch can invalidate an earlier sibling (overflow %p)",
  async (overflow) => {
    const first = mail(4, "first");
    const sibling = mail(4003, "sibling", "other/peer");
    const f = fixture({
      cutAt: 4005,
      entries: [first, mail(4003, "last"), sibling],
      routeEdits: [
        route("sibling", "other/peer", 4004, false),
        route("sibling", "other/peer", 4005),
      ],
      override: ({ kind, start }) =>
        overflow && kind === "batch" && start === 4004
          ? new Response("[]".padEnd(4097))
          : undefined,
    });
    expect(await f.checked({ ...unfiltered, mailboxHistoryBytes: 4096 })).toEqual({
      entries: [{ message: first.message, end: first.t }],
      damage: 4003,
    });
    expect(f.ranges("batch")).toEqual([
      [4, 4003],
      [4004, 4005],
    ]);
    expect(f.ranges("carrier")).toEqual(overflow ? [[4004, 4005]] : []);
    expect(f.ranges("routes", true)).toEqual(overflow ? [[4004, 4005]] : []);
  }
);

const sparseOptions = { ...unfiltered, mailboxHistoryBytes: 4096 };
const overflowSecondBatch = ({ kind, start }: HistoryRequest) =>
  kind === "batch" && start === 4004 ? new Response("[]".padEnd(4097)) : undefined;

test("one sparse lookup catches a withdrawal forty windows after the completed batch", async () => {
  const f = fixture({
    cutAt: 24003,
    entries: [mail(4, "early")],
    routeEdits: [route("early", address, 24003, false)],
    override: overflowSecondBatch,
  });
  expect(await f.checked(sparseOptions)).toEqual({ entries: [], damage: 4 });
  expect(f.ranges("routes", true)).toEqual([[4004, 24003]]);
  expect(f.ranges("routes")).toEqual([]);
  expect(f.requests.filter(({ start }) => start < 4004)).toMatchObject([
    { kind: "batch", start: 4, stop: 4003 },
  ]);
});

test("a sparse lookup releases unchanged subjects and checks a repeated type in its own window", async () => {
  const f = fixture({
    cutAt: 6003,
    entries: [mail(4, "repeat"), mail(5, "stable"), mail(4504, "repeat"), mail(4504, "new")],
    routeEdits: [route("repeat", address, 4503, false), route("new", "other/stray", 4503)],
    override: overflowSecondBatch,
  });
  // The damaged first group hides later candidates in a reconciled read.
  const { typed } = await f.run((service) => service.mailboxEvidenceAt(from, f.cut), sparseOptions);
  expect(typed).toHaveLength(4);
  expect(typed.map(({ end, routing }) => [end, routing?.id])).toEqual(
    expect.arrayContaining([
      [4, undefined],
      [5, "stable"],
      [4504, "repeat"],
      [4504, "new"],
    ])
  );
  expect(f.ranges("routes", true)).toEqual([
    [4004, 6003],
    [4504, 6003],
  ]);
  const lookups = f.requests.filter(({ kind }) => kind === "routes");
  expect(lookups[0]?.values).toContain(messageIri("stable"));
  expect(lookups[1]?.values).not.toContain(messageIri("stable"));
});

test("only a capacity failure splits a retained subject lookup into disjoint windows", async () => {
  for (const overflow of [false, true]) {
    const f = fixture({
      cutAt: 5503,
      entries: [mail(4, "early")],
      routeEdits: [route("early", address, 5503, false)],
      override: (query) => {
        if (query.kind === "routes" && query.start === 4004 && query.stop === 5503)
          return overflow ? overBudget() : new Response(null, { status: 502 });
        return overflowSecondBatch(query);
      },
    });
    const result = f.checked(sparseOptions);
    if (overflow) expect(await result).toEqual({ entries: [], damage: 4 });
    else await expect(result).rejects.toThrow("HTTP 502");
    const windows = [
      [4004, 4503],
      [4504, 5003],
      [5004, 5503],
    ];
    expect(f.ranges("routes", true)).toEqual([[4004, 5503], ...(overflow ? windows : [])]);
  }
});

test("fallback preserves earlier mail and the original window of a new subject", async () => {
  const entries = [mail(4003, "first"), mail(4504, "later")];
  const f = fixture({
    cutAt: 4504,
    entries,
    routeEdits: [route("later", "other/stray", 4503)],
    override: overflowSecondBatch,
  });
  expect(await f.checked(sparseOptions)).toEqual({
    entries: entries.map(({ t, message }) => ({ end: t, message })),
    damage: undefined,
  });
  expect(f.ranges("carrier")).toEqual([[4004, 4504]]);
});

test("a later encoding withdrawal without a type invalidates the original commit", async () => {
  const entry = mail(4003, "last");
  const f = fixture({
    cutAt: 4004,
    entries: [entry],
    routeEdits: [
      [messageIri("last"), "bus:json", JSON.stringify(entry.message), 4004, false, "xsd:string"],
    ],
  });
  expect(await f.checked(unfiltered)).toEqual({ entries: [], damage: 4003 });
});

test("long evidence refuses a failed or malformed response in provider order without retry", async () => {
  const invalid = (t: number) => ["urn:untyped", "bus:json", "{", t, true, "xsd:string"];
  for (const [response, reason] of [
    [new Response(null, { status: 502 }), "502"],
    [Response.json([invalid(505)]), "carrier inventory is inconsistent"],
    [Response.json([invalid(504), invalid(505)]), "entry at t=504 could not be decoded"],
    [Response.json([invalid(504), invalid(4)]), "entry at t=504 could not be decoded"],
    [
      Response.json([["urn:m", "rdf:type", "bus:Message", 4, true, "xsd:string"]]),
      "invalid response",
    ],
  ] as const) {
    const f = fixture({
      cutAt: 504,
      entries: [],
      override: ({ kind }) => (kind === "batch" ? response : undefined),
    });
    await expect(f.checked(unfiltered)).rejects.toMatchObject({
      _tag: "LedgerError",
      message: expect.stringContaining(reason),
    });
    expect(f.requests.map(({ kind }) => kind)).toEqual(["batch"]);
  }
});

test("cancelling the second batch aborts transport and a new read starts at the receipt", async () => {
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Response>();
  let aborted = false;
  const f = fixture({
    cutAt: 4004,
    entries: [],
    override: ({ kind, start }, signal) => {
      if (kind !== "batch" || start !== 4004 || aborted) return;
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          held.resolve(Response.json([]));
        },
        { once: true }
      );
      started.resolve();
      return held.promise;
    },
  });
  try {
    await f.run(
      (service) =>
        Effect.gen(function* () {
          const read = service.mailboxEvidenceAt(from, f.cut);
          const fiber = yield* Effect.forkChild(read);
          yield* Effect.promise(() => started.promise);
          yield* Fiber.interrupt(fiber);
          expect(aborted).toBe(true);
          expect((yield* read).raw.next).toBe(4004);
        }),
      unfiltered
    );
    expect(f.requests.map(({ kind, start }) => [kind, start])).toEqual([
      ["batch", 4],
      ["batch", 4004],
      ["batch", 4],
      ["batch", 4004],
    ]);
  } finally {
    held.resolve(Response.json([]));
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
      expect(f.ranges("batch")).toEqual([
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
  const guard = service.mailboxAdvanceAt;
  if (guard === undefined) throw new Error("Missing route guard");
  const control = { fork: 0, refuse: 0, noCid: 0, borrowed: 0 };
  const cid = (head: number) => (head === control.fork ? "fork-" : "base-") + head;
  const reader = advancingWakeReader(
    Ledger.of({
      ...service,
      nativeCommitFor: ({ head }) => (head === control.noCid ? undefined : cid(head)),
    }),
    (start, prior, cut, accepts) =>
      guard(start, prior, cut, accepts).pipe(
        Effect.map((result) =>
          cut.head === control.borrowed && result._tag === "Reuse" && result.evidence
            ? {
                ...result,
                evidence: {
                  ...result.evidence,
                  raw: { ...result.evidence.raw, borrowedPresence: true as const },
                },
              }
            : result
        )
      ),
    ({ head }, id) => Effect.succeed(head !== control.refuse && cid(head) === id),
    budget
  );
  return {
    control,
    check: (head: number, target = address, key = "standing", topics: readonly string[] = []) =>
      reader(
        {
          subscriber: {
            ...subscriber,
            address: target,
            presence: new Presence({ ...subscriber.presence, topics }),
          },
          position: from,
          cut: { incarnation, head },
        },
        key
      ),
  };
};

test("wake orders same-commit siblings and withholds both when a later carrier is missing", async () => {
  const missing = mail(504, uid(3));
  const f = fixture({
    cutAt: missing.t,
    entries: [mail(4, uid(2)), mail(4, uid(1)), missing],
    visible: (entry, { kind }) => entry !== missing || kind !== "carrier",
  });
  await f.run((service) =>
    Effect.gen(function* () {
      const scan = (cut: Pin) => scanWake(service, { from, cut, subscriber });
      expect((yield* scan({ ...f.cut, head: 4 })).routes).toEqual([
        { end: 4, message: { id: uid(1), to: [address] } },
        { end: 4, message: { id: uid(2), to: [address] } },
      ]);
      expect(yield* Effect.flip(scan(f.cut))).toMatchObject({
        _tag: "LedgerError",
        message: expect.stringContaining("t=504 "),
      });
    })
  );
});

test("a long wake retains only matching routes and guards short advances against sibling edits", async () => {
  const sibling = mail(3950, uid(90), "other/sibling");
  const ambient = mail(20, uid(2), "#build");
  const self = mail(21, uid(3), "*");
  const mixed = mail(4004, uid(100));
  const f = fixture({
    cutAt: 4006,
    entries: [
      mail(8, uid(1), address, "fixture private body"),
      { ...ambient, message: new Message({ ...ambient.message, pierce: ["other/peer", address] }) },
      { ...self, message: new Message({ ...self.message, from: address }) },
      sibling,
      {
        ...mixed,
        message: new Message({
          ...mixed.message,
          to: ["#ship", "other/peer", "*", "#ignored", address, "#build"],
          pierce: ["other/peer"],
        }),
      },
      mail(4005, uid(95)),
    ],
    routeEdits: [route(sibling.message.id, "other/sibling", 4006, false)],
  });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const scans: Array<[number, number]> = [];
        const { check } = wake({
          ...service,
          mailboxEvidenceAt: (start, cut) => {
            scans.push([start, cut.head]);
            return service.mailboxEvidenceAt(start, cut);
          },
        });
        const topics = ["#build", "ship"];
        const read = (head: number) => check(head, address, "standing", topics);
        const initial = yield* read(4004);
        expect(initial).toEqual([
          { end: 8, message: { id: uid(1), to: [address] } },
          { end: 20, message: { id: uid(2), to: ["#build"], pierce: [address] } },
          { end: 4004, message: { id: uid(100), to: ["#ship", "*", address, "#build"] } },
        ]);
        expect(yield* read(4004)).toEqual(initial);
        expect(scans).toEqual([[from, 4004]]);
        expect(yield* read(4005)).toEqual([
          ...initial,
          { end: 4005, message: { id: uid(95), to: [address] } },
        ]);
        expect(f.ranges("advance")).toEqual([[4004, 4005]]);
        expect(scans).toEqual([[from, 4004]]);

        const damage = yield* Effect.flip(read(4006));
        expect(damage.message).toContain("t=3950 ");
        const audience = {
          ...subscriber,
          presence: new Presence({ ...subscriber.presence, topics }),
        };
        expect((yield* readMailboxSlice(service, from, f.cut, audience)).damage).toBe(3950);
        expect(scans).toEqual([
          [from, 4004],
          [from, 4006],
        ]);
      }),
    unfiltered
  );
});

test("an interrupted wake and an unconfirmed cut both leave the long scan to retry", async () => {
  const head = 4004;
  const f = fixture({ cutAt: head, entries: [mail(8, uid(1))] });
  const deadlines: string[] = [];
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        let stalls = true;
        let interrupted = false;
        const starts: number[] = [];
        const { check, control } = wake({
          ...service,
          mailboxEvidenceAt: (start, cut) =>
            Effect.gen(function* () {
              starts.push(start);
              if (stalls) {
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never.pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      interrupted = true;
                    })
                  )
                );
              }
              return yield* service.mailboxEvidenceAt(start, cut);
            }),
        });

        const first = yield* Effect.forkChild(Effect.flip(check(head)));
        yield* Deferred.await(entered);
        yield* TestClock.adjust("10 seconds");
        expect((yield* Fiber.join(first)).message).toBe("Fluree request timed out.");
        expect(interrupted).toBe(true);
        expect(f.ranges("carrier")).toEqual([]);

        stalls = false;
        control.refuse = head;
        expect((yield* Effect.flip(check(head))).message).toContain("could not be confirmed");
        control.refuse = 0;
        const completed = yield* check(head);
        expect(completed.map(({ end }) => end)).toEqual([8]);
        expect(yield* check(head)).toEqual(completed);
        expect(starts).toEqual([from, from, from]);
      }).pipe(
        Effect.provideService(DeadlineLog, (stage) =>
          Effect.sync(() => {
            deadlines.push(stage);
          })
        ),
        Effect.provide(TestClock.layer())
      ),
    unfiltered
  );
  expect(deadlines).toEqual(["wake"]);
});

const withAttentionBus = <A, E>(
  service: Ledger["Service"],
  cut: Pin,
  check: (bus: BusFixture["Service"]) => Effect.Effect<A, E>
) => {
  const installation = "attention-fixture";
  const joined = new Message({
    ...mail(from, uid(0)).message,
    from: address,
    kind: "presence",
    presence: new Presence({
      ...subscriber.presence,
      session: "attention-owner",
      installation,
      topics: ["#build"],
    }),
  });
  const ledger = Ledger.of({
    ...service,
    presenceAt: () => Effect.succeed({ entries: [joined], cut }),
    appendMailboxAck: () => Effect.die("Attention must leave the mailbox receipt unchanged."),
    mailboxAt: () =>
      Effect.succeed({
        status: "FOUND",
        position: from,
        initialT: from,
        current: {
          t: from,
          record: mailboxFactOf(
            {
              version: 1,
              kind: "start",
              operation: joined.id,
              address,
              run: joined.id,
              origin: "join",
              position: from,
            },
            null
          ),
        },
      }),
  });
  return Effect.flatMap(BusFixture, check).pipe(
    Effect.provide(layerBus(installation)),
    Effect.provideService(Ledger, ledger),
    Effect.provide(unavailableQueries)
  );
};
const attentionOwner = { address, session: "attention-owner" };
const attentionCommit = ({ head }: Pin) => "attention-commit-" + head;

test("long attention pages use one complete slice each, including ties and pierced mail", async () => {
  const pierced = mail(4004, uid(8), "#build");
  const f = fixture({
    cutAt: 4006,
    entries: [
      mail(4, uid(1)),
      mail(6, uid(2)),
      mail(8, uid(3)),
      mail(10, uid(4)),
      mail(4002, uid(6)),
      mail(4002, uid(7)),
      { ...pierced, message: new Message({ ...pierced.message, pierce: [address] }) },
      mail(4005, uid(9), "*"),
      mail(4006, uid(10), "other/different-inbox"),
    ],
  });

  await f.run(
    (service) =>
      Effect.gen(function* () {
        const pages = (bus: BusFixture["Service"]) =>
          Effect.gen(function* () {
            const first = yield* mailboxOperations(makeMailboxReader(bus.mailbox)).attention(
              attentionOwner
            );
            expect(first.items.map(({ reason, message }) => [reason, message.id])).toEqual([
              ["pierce", uid(8)],
              ["direct", uid(7)],
              ["direct", uid(6)],
              ["direct", uid(4)],
              ["direct", uid(3)],
            ]);
            expect(first.nextBefore).toBe(uid(3));
            const second = yield* mailboxOperations(makeMailboxReader(bus.mailbox)).attention({
              ...attentionOwner,
              before: uid(3),
            });
            expect(second.items.map(({ message }) => message.id)).toEqual([uid(2), uid(1)]);
            expect(second.nextBefore).toBeUndefined();
            expect(
              yield* mailboxOperations(makeMailboxReader(bus.mailbox)).attention(attentionOwner)
            ).toEqual(first);
          });
        const scans: Array<[number, number]> = [];
        const local = Ledger.of({
          ...service,
          mailboxEvidenceAt: (start, cut) => {
            scans.push([start, cut.head]);
            return service.mailboxEvidenceAt(start, cut);
          },
          readAt: () => Effect.die("Attention already has the complete carriers."),
        });
        yield* withAttentionBus(local, f.cut, pages);
        expect(scans).toEqual([
          [from, 4006],
          [from, 4006],
          [from, 4006],
        ]);
      }),
    unfiltered
  );
});

test("attention retries from the same position after cancellation, damage or a replacement commit", async () => {
  const selected = mail(4004, uid(1));
  const f = fixture({ cutAt: 4004, entries: [mail(4, uid(2)), selected] });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        let condition: "stalled" | "missing" | "wrong" | "forked" | "intact" = "stalled";
        const starts: number[] = [];
        let commit = attentionCommit(f.cut);
        const guarded = Ledger.of({
          ...service,
          nativeCommitFor: () => commit,
          sourceCommitAt: () => Effect.succeed(commit),
          mailboxEvidenceAt: (start, cut) =>
            Effect.gen(function* () {
              starts.push(start);
              if (condition === "stalled") {
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              }
              const evidence = yield* service.mailboxEvidenceAt(start, cut);
              if (condition === "forked") commit = "replacement";
              if (condition !== "missing" && condition !== "wrong") return evidence;
              // A valid earlier match cannot turn a damaged interval into a page.
              const { raw } = evidence;
              const entries = raw.entries.flatMap((entry) => {
                if (entry.message.id !== selected.message.id) return [entry];
                if (condition === "missing") return [];
                return [
                  {
                    ...entry,
                    message: new Message({
                      ...entry.message,
                      to: [address, "other/different-inbox"],
                    }),
                  },
                ];
              });
              return { ...evidence, raw: { ...raw, entries } };
            }),
        });

        yield* withAttentionBus(guarded, f.cut, (bus) =>
          Effect.gen(function* () {
            const { attention } = mailboxOperations(makeMailboxReader(bus.mailbox));
            const focus = attention(attentionOwner);
            const pending = yield* Effect.forkChild(focus);
            yield* Deferred.await(entered);
            yield* Fiber.interrupt(pending);
            for (const fault of ["missing", "wrong", "forked"] as const) {
              condition = fault;
              expect(yield* Effect.flip(focus)).toMatchObject({
                _tag: "LedgerError",
                message: expect.stringContaining(
                  fault === "forked" ? "native commit changed" : `at t=${selected.t}`
                ),
              });
            }
            // The terminal page is empty, but its original cut still needs confirmation.
            commit = attentionCommit(f.cut);
            const end = attention({ ...attentionOwner, before: uid(2) });
            expect((yield* Effect.flip(end))._tag).toBe("LedgerError");
            condition = "intact";
            commit = attentionCommit(f.cut);
            expect(yield* end).toEqual({ items: [] });
            expect((yield* focus).items.map(({ message }) => message.id)).toEqual([
              selected.message.id,
              uid(2),
            ]);
            expect(starts).toEqual(Array(7).fill(from));
          })
        );
      }),
    unfiltered
  );
});

test.each(["headers", "body", "caller"] as const)(
  "the interrupted request keeps its own age and deadline attribution (%s)",
  async (phase) => {
    const first = Promise.withResolvers<void>();
    const headers = Promise.withResolvers<Response>();
    const stalled = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    const spans: Tracer.NativeSpan[] = [];
    const f = fixture({
      cutAt: from + 501,
      entries: [],
      override: ({ start }, signal) => {
        if (start === from + 1) {
          first.resolve();
          return headers.promise;
        }
        signal.addEventListener("abort", () => pending.resolve(Response.json([])), { once: true });
        stalled.resolve();
        return pending.promise;
      },
    });
    try {
      await f.run((service) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(Effect.flip(service.readAt(from, f.cut)));
          yield* Effect.promise(() => first.promise);
          yield* TestClock.adjust("8 seconds");
          if (phase === "caller") return yield* Fiber.interrupt(fiber);
          // Either the next request stalls, or the first request has only delivered headers.
          headers.resolve(
            phase === "headers"
              ? Response.json([])
              : new Response(
                  new ReadableStream({ pull: () => stalled.resolve() }, { highWaterMark: 0 })
                )
          );
          yield* Effect.promise(() => stalled.promise);
          yield* TestClock.adjust("2 seconds");
          expect((yield* Fiber.join(fiber)).message).toBe("Fluree request timed out.");
        }).pipe(recordSpans(spans), Effect.provide(TestClock.layer()))
      );
      const span = spans.find((s) => s.name === "Ledger.readAt");
      expect(span?.attributes.get("mailbox.range")).toBe("501-4000");
      expect(span?.attributes.get("mailbox.deadline")).toBe(
        phase === "caller" ? undefined : "carriers"
      );
      expect(span?.attributes.get("mailbox.phase")).toBe(phase === "body" ? "body" : "headers");
      const age = { headers: "1_to_5s", body: "9s_or_more", caller: "5_to_9s" };
      expect(span?.attributes.get("mailbox.request_age")).toBe(age[phase]);
    } finally {
      headers.resolve(Response.json([]));
      pending.resolve(Response.json([]));
    }
  }
);

test.each(["carrier", "routes", "changes"] as const)(
  "only the owning deadline reports a stalled %s request",
  async (stalled) => {
    const spans: Tracer.NativeSpan[] = [];
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Response>();
    const typeStarted = Promise.withResolvers<void>();
    const sibling = Promise.withResolvers<Response | undefined>();
    const deadlines: [string, string][] = [];
    const origin = stalled === "changes" ? "bus_wake" : "bus_read";
    let aborted = false;
    const f = fixture({
      cutAt: stalled === "changes" ? 504 : from + 32_001,
      // Let the carrier deadline win while the younger candidate request is in flight.
      wrap: (bounded) => (effect, stage) =>
        stalled === "carrier" && stage === "candidates"
          ? Effect.delay(bounded(effect, stage), "2 seconds")
          : bounded(effect, stage),
      entries: [mail(4, uid(4))],
      override: ({ kind, start }, signal) => {
        // The standalone guard after overflow is still governed by the original wake deadline.
        if (kind === "advance") return new Response("[]".padEnd(1025));
        if (stalled !== "changes" && kind === "types" && start === from + 1) {
          typeStarted.resolve();
          signal.addEventListener("abort", () => sibling.resolve(Response.json([])), {
            once: true,
          });
          return sibling.promise;
        }
        if (kind !== stalled) return undefined;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            held.resolve(Response.json([]));
          },
          { once: true }
        );
        entered.resolve();
        return held.promise;
      },
    });
    try {
      await f.run(
        (service) =>
          Effect.gen(function* () {
            const guard = service.mailboxAdvanceAt;
            // Start the guard after the wake timer to avoid a tie between deadlines.
            const reader = wake({
              ...service,
              mailboxAdvanceAt: (...args) => {
                if (!guard) throw new Error("Missing route guard");
                return Effect.delay(guard(...args), "1 second");
              },
            });
            if (stalled === "changes") yield* reader.check(503);
            // The same cut one position later is exactly 32,000 commits and needs no route.
            if (stalled === "routes") {
              const empty = yield* readMailboxSlice(service, from + 1, f.cut, subscriber);
              expect(empty).toEqual({ entries: [], damage: undefined });
            }
            const reading =
              stalled === "changes"
                ? reader.check(504).pipe(Effect.asVoid)
                : readMailboxSlice(service, from, f.cut, subscriber).pipe(Effect.asVoid);
            const fiber = yield* Effect.forkChild(Effect.flip(reading));
            if (stalled === "changes") yield* TestClock.adjust("1 second");
            if (stalled === "routes") {
              yield* Effect.promise(() => typeStarted.promise);
              yield* TestClock.adjust("2 seconds");
              sibling.resolve(undefined);
            }
            yield* Effect.promise(() => entered.promise);
            yield* TestClock.setTime(10_000);
            expect((yield* Fiber.join(fiber)).message).toBe("Fluree request timed out.");
            expect(aborted).toBe(true);
          }).pipe(
            recordSpans(spans),
            withRequestOrigin(origin),
            Effect.provideService(DeadlineLog, (stage, caller) =>
              Effect.sync(() => {
                deadlines.push([stage, caller]);
              })
            ),
            Effect.provide(TestClock.layer())
          ),
        stalled === "changes" ? { ...unfiltered, mailboxHistoryBytes: 1024 } : undefined
      );
      expect(deadlines).toEqual([
        [
          stalled === "changes" ? "wake" : stalled === "carrier" ? "carriers" : "candidates",
          origin,
        ],
      ]);
      const timed = spans.filter((span) => span.attributes.has("mailbox.type_elapsed"));
      expect(timed.map((span) => [span.name, span.attributes.get("mailbox.type_elapsed")])).toEqual(
        stalled === "routes" ? [["Ledger.mailboxCandidatesAt", "2_to_4s"]] : []
      );
      if (stalled === "carrier") {
        expect(spans.flatMap((span) => span.attributes.get("mailbox.deadline") ?? [])).toEqual([
          "carriers",
        ]);
        const candidate = spans.find((span) => span.name === "Ledger.mailboxCandidatesAt");
        expect(candidate?.attributes.get("mailbox.interrupted")).toBe("candidate_types");
        expect(candidate?.attributes.get("mailbox.phase")).toBe("headers");
        expect(candidate?.attributes.get("mailbox.request_age")).toBe("5_to_9s");
      }
    } finally {
      held.resolve(Response.json([]));
      sibling.resolve(Response.json([]));
    }
  }
);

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
          // A 500-commit advance can still leave a 501-commit tail.
          expect(f.ranges("changes")).toEqual([[505, 1004]]);
          f.requests.length = 0;
          const error = yield* Effect.flip(check(1006));
          expect(error.message).toContain("t=8 ");
          expect(f.carrierRanges()).toEqual([
            [1004, 1006],
            [4, 1006],
          ]);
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
    entries: [
      mail(8, uid(10)),
      mail(950, uid(90), "other/sibling"),
      mail(1002, uid(5)),
      mail(1003, uid(80)),
    ],
    routeEdits: [route(uid(90), "other/sibling", 1004, false)],
  });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check } = wake(service);
        expect((yield* check(1002)).map((entry) => entry.end)).toEqual([8, 1002]);
        f.requests.length = 0;
        expect((yield* check(1003)).map((entry) => entry.message.id)).toEqual([
          uid(10),
          uid(5),
          uid(80),
        ]);
        expect(f.requests.map(({ kind, start, stop }) => [kind, start, stop])).toEqual([
          ["advance", 504, 1003],
        ]);

        f.requests.length = 0;
        expect((yield* Effect.flip(check(1004))).message).toContain("t=950 ");
        expect(f.carrierRanges()).toEqual([
          [1004, 1004],
          [4, 1004],
        ]);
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
        yield* check(504);
        control.fork = 504;
        yield* check(505);
        control.borrowed = 506;
        yield* check(506);
        yield* check(507);
        control.noCid = 508;
        yield* check(508);
        yield* check(509);
        yield* check(1010);
        yield* check(1011, address, "new subscription");
        expect(f.carrierRanges()).toEqual([
          [4, 504],
          [4, 505],
          [504, 506],
          [4, 507],
          [4, 508],
          [4, 509],
          [4, 1010],
          [4, 1011],
        ]);
      }),
    unfiltered
  );
});

test("a failed final confirmation cannot install progress and eviction is bounded across inboxes", async () => {
  const second = "claude/other";
  const f = fixture({ cutAt: 506, entries: [mail(8, uid(1)), mail(9, uid(2), second)] });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check, control } = wake(service, 300);
        yield* check(504);
        yield* check(504);
        control.refuse = 505;
        yield* Effect.flip(check(505));
        control.refuse = 0;
        const firstRoutes = yield* check(505);
        expect(f.carrierRanges()).toEqual([
          [4, 504],
          [504, 505],
          [504, 505],
        ]);

        // Only one fits. A repeated sweep must keep one hit, even when the other
        // inbox comes first. A later commit can displace the old proof.
        f.requests.length = 0;
        const secondRoutes = yield* check(505, second);
        expect(secondRoutes.map((r) => r.message.id)).toEqual([uid(2)]);
        expect(firstRoutes.map((r) => r.message.id)).toEqual([uid(1)]);
        expect(f.carrierRanges()).toEqual([[4, 505]]);
        for (let pass = 0; pass < 2; pass++) {
          f.requests.length = 0;
          expect(yield* check(505, second)).toEqual(secondRoutes);
          expect(f.carrierRanges()).toEqual([[4, 505]]);
          expect(yield* check(505)).toEqual(firstRoutes);
          expect(f.carrierRanges()).toEqual([[4, 505]]);
        }
        f.requests.length = 0;
        expect(yield* check(506, second)).toEqual(secondRoutes);
        expect(yield* check(506, second)).toEqual(secondRoutes);
        expect(f.carrierRanges()).toEqual([[4, 506]]);
      }),
    unfiltered
  );
});

test("wide wake proofs drop unrelated recipients but oversized matching routes stay cold", async () => {
  const second = "claude/other";
  const wide = Array.from({ length: 60 }, (_, i) => `other/téam-member-${i}`);
  const topics = (target: string) => wide.map((_, i) => `#${target}/téam-${i}`);
  const entries = [address, second].map((target, i) => ({
    t: 8,
    message: new Message({
      ...mail(8, uid(i + 1)).message,
      to: [target, "#build", ...wide, ...topics(target)],
      pierce: [target],
    }),
  }));
  const f = fixture({ cutAt: 4004, entries });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        let calls = 0;
        const observed = {
          ...service,
          mailboxEvidenceAt: (start: number, cut: Pin) => {
            calls++;
            return service.mailboxEvidenceAt(start, cut);
          },
        };
        // Before packing, each proof drops from about 3 KiB to 1.6 KiB when scoped to its inbox.
        const { check } = wake(observed, 2200);
        for (let pass = 0; pass < 2; pass++) {
          for (const [i, target] of [address, second].entries()) {
            const matching = topics(target);
            const message = { id: uid(i + 1), to: [target, ...matching], pierce: [target] };
            expect(yield* check(4004, target, "standing", matching)).toEqual([{ end: 8, message }]);
          }
          expect(calls).toBe(2);
        }
        const small = wake(observed, 1024);
        const read = () => small.check(4004, address, "standing", topics(address));
        const cold = yield* read();
        expect(cold).toEqual([
          { end: 8, message: { id: uid(1), to: [address, ...topics(address)], pierce: [address] } },
        ]);
        expect(yield* read()).toEqual(cold);
        expect(calls).toBe(4);

        // Each empty proof fits on its own. At the same cut the second cannot evict the first.
        const shared = wake(observed, 165);
        for (const target of ["other/one", "other/two", "other/one", "other/two"]) {
          expect(yield* shared.check(4004, target)).toEqual([]);
        }
        expect(calls).toBe(7);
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
    override: ({ kind, start, stop }) => {
      if (kind === "batch")
        return Response.json([
          [subject, "rdf:type", "bus:Message", 504, true, "@id"],
          [subject, "bus:json", JSON.stringify(late.message), 504, true, "xsd:string"],
          [subject, "bus:id", late.message.id, 503, true, "xsd:string"],
          [subject, "bus:from", late.message.from, 503, true, "xsd:string"],
          route(late.message.id, address, 503),
        ]);
      if (start !== 504 || stop !== 504) return;
      // Preserve the late type event. Its route assertions are in the closed window.
      if (kind === "advance")
        return Response.json([
          [subject, "rdf:type", "bus:Message", 504, true, "@id", true, null, null],
          [...evidenceCarrier(late), null],
          guardRow(subject, 504),
        ]);
      if (kind === "routes") return Response.json([]);
      return;
    },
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

test("a failed advance cannot fall back to a different history or install progress", async () => {
  const subject = messageIri(uid(2));
  let replace = false;
  const bad = [
    new Response("[["),
    Response.json([guardRow(subject, 504)]), // In the replay window, but not after the prior head.
    Response.json([[...evidenceCarrier(mail(505, uid(2))), subject]]),
  ];
  const f = fixture({
    cutAt: 505,
    entries: [mail(8, uid(1)), mail(505, uid(2))],
    override: ({ kind }) => {
      if (kind !== "advance") return undefined;
      if (replace) f.current.incarnation = "replacement";
      return bad.shift();
    },
  });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check } = wake(service);
        yield* check(504);
        f.requests.length = 0;
        const attempts = bad.length;
        for (let i = 0; i < attempts; i++) {
          expect((yield* Effect.flip(check(505))).message).toBe(
            "Fluree returned an invalid response."
          );
        }
        replace = true;
        expect((yield* Effect.flip(check(505))).message).toContain("entry snapshot is unavailable");
        f.current.incarnation = incarnation;
        replace = false;
        expect((yield* check(505)).map((row) => row.end)).toEqual([8, 505]);
        expect(f.requests.map(({ kind }) => kind)).toEqual(Array(attempts + 2).fill("advance"));
      }),
    unfiltered
  );
});

test("a partial guard is a refusal and a retry checks the same old proof again", async () => {
  let interrupted = true;
  const requestSummary = recording();
  const f = fixture({
    cutAt: 1004,
    entries: [mail(8, uid(1))],
    override: ({ kind, start }) =>
      kind === "changes" && start === 505 && interrupted ? new Response("[[") : undefined,
  });
  await f.run(
    (service) =>
      Effect.gen(function* () {
        const { check } = wake(service);
        yield* check(504);
        f.requests.length = 0;
        expect((yield* Effect.flip(check(1004))).message).toBe(
          "Fluree returned an invalid response."
        );
        expect(f.carrierRanges()).toEqual([]);
        interrupted = false;
        expect((yield* check(1004)).map((x) => x.end)).toEqual([8]);
        expect(f.ranges("changes")).toEqual([
          [505, 1004],
          [505, 1004],
        ]);
        expect(f.carrierRanges()).toEqual([[504, 1004]]);
      }),
    { ...unfiltered, requestSummary }
  );
  expect(firstBin(requestSummary, "route_changes")).toEqual([2, 2, 0, 0, 0, 1, 1, 0]);
  expect(firstBin(requestSummary, "candidate_events")).toEqual([2, 2, 0, 0, 0, 2, 0, 0]);
});

test.each([false, true])(
  "an over-budget advance splits before deciding prefix reuse (guard overflow %p)",
  async (overflow) => {
    const f = fixture({
      cutAt: 505,
      entries: [mail(8, uid(1)), mail(505, uid(2))],
      override: ({ kind }) => {
        if (kind === "advance") return new Response("[]".padEnd(1025));
        // The smaller carrier allowance must not shrink the standalone guard's budget.
        if (kind === "changes")
          return overflow
            ? overBudget()
            : new Response(JSON.stringify([[messageIri(uid(2)), 505]]).padEnd(1025));
        return undefined;
      },
    });
    await f.run(
      (service) =>
        Effect.gen(function* () {
          const { check } = wake(service);
          yield* check(504);
          f.requests.length = 0;
          expect((yield* check(505)).map((row) => row.end)).toEqual([8, 505]);
          expect(f.ranges("advance")).toEqual([[504, 505]]);
          expect(f.ranges("changes")).toEqual([[505, 505]]);
          expect(f.carrierRanges()).toEqual([
            [504, 505],
            ...(overflow
              ? [
                  [4, 505],
                  [4, 505],
                ]
              : [[504, 505]]),
          ]);
        }),
      { ...unfiltered, mailboxHistoryBytes: 1024 }
    );
  }
);
