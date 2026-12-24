import { describe, expect, test } from "bun:test";
import { layerFluree } from "@agent-bus/app/ledger";
import { Ledger } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Exit, Fiber, Layer, Logger } from "effect";
import { FetchHttpClient } from "effect/http";
import { PRESENCE_NODES } from "../services/bus/src/service/model/policy/activity-read.ts";
import { messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import { mailboxFactOf } from "../services/bus/src/service/model/policy/mailbox-record.ts";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import { takeMail } from "./mailbox-reader.ts";

const valid = (id: string, to = ["codex/a"]) =>
  JSON.stringify({
    id,
    ts: "2026-01-01T00:00:00Z",
    from: "other/b",
    to,
    kind: "message",
    body: id,
  });
const presence = (id: string, session: string) =>
  JSON.stringify({
    id,
    ts: "2026-01-01T00:00:00Z",
    from: "codex/a",
    to: ["*"],
    kind: "presence",
    body: "joined",
    presence: {
      runtime: "codex",
      status: "joined",
      topics: [],
      session,
      installation: "test-installation",
    },
  });
const malformed = '{"secret":"DO-NOT-LEAK"';
const invalid = JSON.stringify({ id: "DO-NOT-LEAK", kind: "message" });

const messageRow = (json: string, t: number) => {
  try {
    const row = JSON.parse(json) as { id?: string; from?: string; to?: Array<string> };
    return { ...row, subject: messageIri(row.id ?? `unreadable-${t}`) };
  } catch {
    return { subject: messageIri(`unreadable-${t}`) };
  }
};

/**
 * A stored presence as the pinned read returns it (`PRESENCE_NODES`): its node, the entry's and
 * the id's commits, the id, the entry and the sender, bound to the node, id and sender it names.
 */
const presenceRow = ([json, t]: readonly [string, number]) => {
  let named: { id?: unknown; from?: unknown } = {};
  try {
    named = JSON.parse(json);
  } catch {}
  return [
    `urn:agent-bus:message:${String(named.id)}`,
    t,
    t,
    typeof named.id === "string" ? named.id : null,
    json,
    typeof named.from === "string" ? named.from : null,
  ];
};

/** Only the Fluree HTTP responses are controlled; production Ledger and Bus are used. */
const fixture = () => {
  let head = 1;
  let entries: Array<readonly [string, number]> = [];
  let presences: Array<readonly [string, number]> = [];
  let inserts = 0;
  let incarnation = "instance";
  let afterWindow: (() => void) | undefined;
  let afterPresence: (() => void) | undefined;
  let held: (() => void) | undefined;
  const windows: Array<string> = [];
  const presenceSelects: Array<unknown> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path.includes("/exists/")) return Response.json({ exists: true });
      if (path.includes("/info/")) return Response.json({ ledger: { t: head } });
      if (path.includes("/show/")) return Response.json({ id: incarnation });
      if (path.endsWith("/insert")) {
        inserts += 1;
        return Response.json({});
      }
      if (path.endsWith("/query")) {
        const query: unknown = await request.json();
        const body = JSON.stringify(query);
        // Presence is read at the cut: every typed node with its entry, id and sender.
        if (body.includes("bus:Presence")) {
          presenceSelects.push(
            typeof query === "object" && query !== null && "select" in query ? query.select : null
          );
          const rows = presences.map(presenceRow);
          afterPresence?.();
          afterPresence = undefined;
          return Response.json(rows);
        }
        if (held !== undefined) {
          held();
          held = undefined;
          await new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve())
          );
          return new Response(null, { status: 499 });
        }
        const bounds = [...body.matchAll(/@t:(\d+)/g)].map((m) => Number(m[1]));
        const [start = 0, end = 0] = bounds;
        windows.push(`${start}-${end}`);
        afterWindow?.();
        afterWindow = undefined;
        const selected = entries.filter(([, t]) => t >= start && t <= end);
        const fields =
          typeof query === "object" && query !== null && "select" in query
            ? JSON.stringify(query.select)
            : "";
        if (fields === '["?m","?json","?t"]') {
          return Response.json(selected.map(([json, t]) => [messageRow(json, t).subject, json, t]));
        }
        if (fields === '["?m","?t","?op"]') {
          return Response.json(selected.map(([json, t]) => [messageRow(json, t).subject, t, true]));
        }
        const combined = fields === '["?m","?p","?value","?t","?op","?datatype","?isType"]';
        if (combined || fields === '["?m","?p","?value","?t","?op","?datatype"]') {
          const subjectBindings =
            typeof query === "object" && query !== null && "values" in query
              ? JSON.stringify(query.values)
              : undefined;
          const types = combined
            ? selected.map(([json, t]) => [
                messageRow(json, t).subject,
                "rdf:type",
                "bus:Message",
                t,
                true,
                "@id",
                true,
              ])
            : [];
          const routes = selected.flatMap(([json, t]) => {
            const { subject, id, from, to } = messageRow(json, t);
            if (
              (subjectBindings !== undefined &&
                !subjectBindings.includes(JSON.stringify(subject))) ||
              id === undefined ||
              from === undefined ||
              to === undefined
            )
              return [];
            const values = [["id", id], ["from", from], ...to.map((to) => ["to", to])];
            return values.map(([predicate, value]) => [
              subject,
              `bus:${predicate}`,
              value,
              t,
              true,
              "xsd:string",
              ...(combined ? [false] : []),
            ]);
          });
          return Response.json([...types, ...routes]);
        }
        return fields === '["?json","?t"]'
          ? Response.json(selected)
          : new Response(null, { status: 400 });
      }
      if (path.endsWith("/events"))
        return new Response("", { headers: { "content-type": "text/event-stream" } });
      return new Response(null, { status: 404 });
    },
  });
  const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
  const ledger = layerFluree({ url: server.url.origin, ledger: "test:main" }).pipe(
    Layer.provide(platform)
  );
  let cursor = 0;
  let writes = 0;
  let cursorReads = 0;
  // Control the current position and its writes independently of the production HTTP scan.
  const positioned = Layer.effect(Ledger)(
    Effect.map(Ledger, (actual) =>
      Ledger.of({
        ...actual,
        mailboxAt: (address, _cut) =>
          Effect.sync(() => {
            cursorReads++;
            return {
              status: "FOUND" as const,
              position: cursor,
              initialT: 1,
              current: {
                t: 1,
                record: mailboxFactOf(
                  {
                    version: 1,
                    kind: "start",
                    operation: "00000000-0001-7000-8000-000000000001",
                    address,
                    run: "join",
                    origin: "join",
                    position: cursor,
                  },
                  null
                ),
              },
            };
          }),
        appendMailboxAck: (record, cut) =>
          Effect.sync(() => {
            cursor = record.through;
            writes += 1;
            return { status: "APPLIED", cut };
          }),
      })
    )
  ).pipe(Layer.provideMerge(ledger));
  const bus = layerBus("test-installation").pipe(Layer.provideMerge(positioned));
  return {
    ledger,
    bus,
    set: (value: {
      head: number;
      entries: Array<readonly [string, number]>;
      presences: Array<readonly [string, number]>;
    }) => {
      head = value.head;
      entries = value.entries;
      presences = value.presences;
    },
    state: () => ({ cursor, writes, inserts, windows: [...windows] }),
    presenceSelects: () => presenceSelects,
    cursorReads: () => cursorReads,
    replaceAfterPresence: () => {
      afterPresence = () => {
        incarnation = "replacement";
      };
    },
    replaceAfterWindow: () => {
      afterWindow = () => {
        incarnation = "replacement";
      };
    },
    holdRead: () =>
      new Promise<void>((resolve) => {
        held = resolve;
      }),
    stop: () => server.stop(true),
  };
};

const expectSafe = (error: { readonly _tag: string; readonly message: string }, t: number) => {
  expect(error._tag).toBe("LedgerError");
  expect(error.message).toBe(`A ledger entry at t=${t} could not be decoded.`);
  expect(JSON.stringify(error)).not.toContain("DO-NOT-LEAK");
};

describe("complete Fluree reads", () => {
  test("pure wake observation refuses late-window message damage, presence damage and same-head replacement without cursor writes", async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const observe = bus.observeWake({ address: "codex/a", session: "owner" });
          f.set({
            head: 502,
            entries: [
              [valid("one"), 2],
              [malformed, 501],
            ],
            presences: [[presence("join", "owner"), 1]],
          });
          expectSafe(yield* Effect.flip(observe), 501);
          expect(f.state()).toMatchObject({ cursor: 0, writes: 0, inserts: 0 });
          f.set({ head: 502, entries: [[valid("one"), 2]], presences: [[malformed, 1]] });
          expect((yield* Effect.flip(observe))._tag).toBe("LedgerError");
          f.set({
            head: 502,
            entries: [[valid("one"), 2]],
            presences: [[presence("join", "owner"), 1]],
          });
          f.replaceAfterWindow();
          expect((yield* Effect.flip(observe))._tag).toBe("LedgerError");
          expect(f.state()).toMatchObject({ cursor: 0, writes: 0, inserts: 0 });
        }).pipe(Effect.provide(f.bus))
      );
    } finally {
      f.stop();
    }
  });

  test("binding-only authority refuses malformed presence and same-head replacement without mail or cursor access", async () => {
    const f = fixture();
    const expectedBinding: Parameters<
      BusFixture["Service"]["checkWakeBinding"]
    >[0]["expectedBinding"] = {
      address: "codex/a",
      session: "owner",
      runtime: "codex",
      installation: "test-installation",
      incarnation: "instance",
      run: "join",
    };
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const check = bus.checkWakeBinding({
            address: "codex/a",
            session: "owner",
            expectedBinding,
          });
          // Deliberately malformed mail is irrelevant to binding authority.
          f.set({
            head: 502,
            entries: [[malformed, 501]],
            presences: [[presence("join", "owner"), 1]],
          });
          expect((yield* check).binding).toEqual(expectedBinding);
          expect(f.state()).toMatchObject({ cursor: 0, writes: 0, inserts: 0, windows: [] });
          f.set({ head: 502, entries: [], presences: [[malformed, 1]] });
          expect((yield* Effect.flip(check))._tag).toBe("LedgerError");
          f.set({
            head: 502,
            entries: [[malformed, 501]],
            presences: [[presence("join", "owner"), 1]],
          });
          f.replaceAfterPresence();
          expect((yield* Effect.flip(check))._tag).toBe("LedgerError");
          expect(f.cursorReads()).toBe(0);
          expect(f.state()).toMatchObject({ cursor: 0, writes: 0, inserts: 0, windows: [] });
        }).pipe(Effect.provide(f.bus))
      );
    } finally {
      f.stop();
    }
  });
  test("fails malformed and schema-invalid entries, including a later window; valid rows remain ordered", async () => {
    const f = fixture();
    const logs: Array<string> = [];
    const capture = Logger.make(({ message }) => logs.push(String(message)));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const ledger = yield* Ledger;
          f.set({
            head: 502,
            entries: [
              [valid("one"), 1],
              [malformed, 501],
            ],
            presences: [],
          });
          expectSafe(yield* Effect.flip(ledger.read(0)), 501);
          expect(f.state().windows).toEqual(["1-500", "501-502"]);
          f.set({
            head: 19,
            entries: [
              [valid("one"), 2],
              [invalid, 7],
            ],
            presences: [],
          });
          expectSafe(yield* Effect.flip(ledger.read(0)), 7);
          f.set({
            head: 2,
            entries: [
              [valid("one"), 1],
              [valid("two"), 2],
            ],
            presences: [],
          });
          const slice = yield* ledger.read(0);
          expect(slice.entries.map(({ message, end }) => [message.id, end])).toEqual([
            ["one", 1],
            ["two", 2],
          ]);
          expect(slice.next).toBe(2);
          f.set({ head: 2, entries: [], presences: [] });
          expect(yield* ledger.read(0)).toEqual({ entries: [], next: 2 });
        }).pipe(Effect.provide(Layer.mergeAll(f.ledger, Logger.layer([capture]))))
      );
      expect(logs.join("\n")).not.toContain("DO-NOT-LEAK");
    } finally {
      f.stop();
    }
  });

  test("limited owner reads and background delivery leave cursor and callbacks untouched on later damage", async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          f.set({
            head: 501,
            entries: [
              [valid("first"), 1],
              [invalid, 501],
            ],
            presences: [[presence("join", "owner"), 1]],
          });
          expectSafe(yield* Effect.flip(takeMail(bus, "codex/a", "owner", 1)), 501);
          expectSafe(yield* Effect.flip(takeMail(bus, "codex/a", "owner")), 501);
          let nudges = 0;
          let idles = 0;
          expectSafe(
            yield* Effect.flip(
              bus.deliver(
                "codex/a",
                () =>
                  Effect.sync(() => {
                    nudges += 1;
                  }),
                {
                  idle: () =>
                    Effect.sync(() => {
                      idles += 1;
                    }),
                }
              )
            ),
            501
          );
          expect({ ...f.state(), windows: undefined, nudges, idles }).toEqual({
            cursor: 0,
            writes: 0,
            inserts: 0,
            windows: undefined,
            nudges: 0,
            idles: 0,
          });
          f.set({
            head: 2,
            entries: [
              [valid("elsewhere", ["other/c"]), 1],
              [malformed, 2],
            ],
            presences: [[presence("join", "owner"), 1]],
          });
          expectSafe(
            yield* Effect.flip(
              bus.deliver(
                "codex/a",
                () =>
                  Effect.sync(() => {
                    nudges += 1;
                  }),
                {
                  idle: () =>
                    Effect.sync(() => {
                      idles += 1;
                    }),
                }
              )
            ),
            2
          );
          expectSafe(
            yield* Effect.flip(
              bus.deliver(
                "codex/a",
                () =>
                  Effect.sync(() => {
                    nudges += 1;
                  }),
                {
                  idle: () =>
                    Effect.sync(() => {
                      idles += 1;
                    }),
                }
              )
            ),
            2
          );
          expect({ cursor: f.state().cursor, writes: f.state().writes, nudges, idles }).toEqual({
            cursor: 0,
            writes: 0,
            nudges: 0,
            idles: 0,
          });
          f.set({
            head: 2,
            entries: [
              [valid("first"), 1],
              [valid("second"), 2],
            ],
            presences: [[presence("join", "owner"), 1]],
          });
          expect((yield* takeMail(bus, "codex/a", "owner", 1)).map((m) => m.id)).toEqual(["first"]);
          expect(f.state().cursor).toBe(1);
        }).pipe(Effect.provide(f.bus))
      );
    } finally {
      f.stop();
    }
  });

  test("interrupting a pending read remains interruption rather than a decode error", async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const ledger = yield* Ledger;
          const arrived = f.holdRead();
          const fiber = yield* Effect.forkChild(ledger.read(0));
          yield* Effect.promise(() => arrived);
          yield* Fiber.interrupt(fiber);
          expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
        }).pipe(Effect.provide(f.ledger))
      );
    } finally {
      f.stop();
    }
  });

  test("damaged complete presence history refuses roster, takeover and leave before mutations", async () => {
    const f = fixture();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const bus = yield* BusFixture;
          const ledger = yield* Ledger;
          for (const damaged of [malformed, invalid]) {
            for (const { presences, t } of [
              {
                presences: [
                  [presence("old", "old"), 3],
                  [damaged, 9],
                ] as const,
                t: 9,
              },
              {
                presences: [
                  [damaged, 3],
                  [presence("new", "owner"), 8],
                ] as const,
                t: 3,
              },
            ]) {
              f.set({ head: 19, entries: [], presences: [...presences] });
              expectSafe(
                yield* Effect.flip(Effect.map(ledger.presenceAt(), (read) => read.entries)),
                t
              );
              expectSafe(yield* Effect.flip(bus.peers), t);
              expectSafe(yield* Effect.flip(bus.ownedAddresses("owner", "codex")), t);
              expectSafe(yield* Effect.flip(takeMail(bus, "codex/a", "owner")), t);
              expectSafe(
                yield* Effect.flip(
                  bus.publish({ from: "codex/a", session: "owner", to: ["*"], body: "x" })
                ),
                t
              );
              expectSafe(
                yield* Effect.flip(
                  bus.join({ address: "codex/a", runtime: "codex", session: "owner", cwd: "." })
                ),
                t
              );
              expectSafe(
                yield* Effect.flip(
                  bus.join({
                    address: "codex/a",
                    runtime: "codex",
                    session: "owner",
                    replay: true,
                    cwd: ".",
                  })
                ),
                t
              );
              expectSafe(
                yield* Effect.flip(
                  bus.join({
                    address: "codex/unrelated",
                    runtime: "codex",
                    session: "unrelated",
                    cwd: ".",
                  })
                ),
                t
              );
              expectSafe(
                yield* Effect.flip(
                  bus.join({
                    address: "codex/a",
                    runtime: "codex",
                    session: "new",
                    takeover: "old",
                    cwd: ".",
                  })
                ),
                t
              );
              expectSafe(yield* Effect.flip(bus.leave("codex/a", "owner")), t);
              expect(f.state()).toMatchObject({ cursor: 0, writes: 0, inserts: 0 });
            }
          }
          f.set({
            head: 2,
            entries: [],
            presences: [
              [presence("old", "old"), 1],
              [presence("new", "owner"), 2],
            ],
          });
          expect((yield* bus.peers).map((p) => [p.address, p.joinId])).toEqual([
            ["codex/a", "new"],
          ]);
          expect(f.presenceSelects().length).toBeGreaterThan(0);
          expect(
            f
              .presenceSelects()
              .every((select) => JSON.stringify(select) === JSON.stringify(PRESENCE_NODES.select))
          ).toBe(true);
        }).pipe(Effect.provide(f.bus))
      );
    } finally {
      f.stop();
    }
  });
});
