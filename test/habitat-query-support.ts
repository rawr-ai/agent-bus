import { expect } from "bun:test";
import { carrierBytes } from "@agent-bus/protocol/carrier";
import { Message, Origin } from "@agent-bus/protocol/messages";
import { QueryEnvelope, type SavedQueryInput } from "@agent-bus/protocol/query";
import { type Ledger, QueryGateway } from "@agent-bus/store/contract";
import { RequestOrigin } from "@agent-bus/store/observation";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import type { Coordination } from "../resources/coordination/contract.ts";
import type { ModernHttp } from "../scripts/private-modern-http.ts";

const recipient = "fixture/reader";
const search = {
  name: "search" as const,
  args: { text: "kiwi", participants: [recipient], limit: 1 },
};
type Request = typeof SavedQueryInput.Type;

/** Hold only the continuation lookups. Ranking and hydration both use the real ledger. */
export function queryProof() {
  const full = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  let measuring = false;
  let rankings = 0;
  let lookups = 0;
  const layer = Layer.effect(QueryGateway)(
    Effect.map(QueryGateway, (gateway) =>
      QueryGateway.of({
        ...gateway,
        jsonld: (...args) =>
          Effect.gen(function* () {
            if (measuring) {
              const origin = yield* RequestOrigin;
              if (origin === "bus_search_rank") rankings++;
              if (origin === "bus_search_encodings" && ++lookups > 1) {
                if (lookups === 5) yield* Deferred.succeed(full, undefined);
                yield* Deferred.await(release);
              }
            }
            return yield* gateway.jsonld(...args);
          }),
      })
    )
  );

  const run = (
    pool: Coordination["pool"],
    sender: string,
    send: (to: string) => Effect.Effect<{ readonly id?: string }, unknown>,
    ledger: Ledger["Service"],
    http: (name: string) => ModernHttp,
    local: (input: Request) => Effect.Effect<unknown, unknown>
  ) =>
    Effect.gen(function* () {
      const a = yield* send(recipient);
      yield* send("fixture/unrelated");
      const b = yield* send(recipient);
      if (!a.id || !b.id) throw new Error("Missing query fixture publish id");
      const t = yield* ledger.end;
      // A fresh index can briefly return no matches. Equal text ties in commit order.
      const warm = { ...search, args: { ...search.args, limit: 10 } };
      const decode = Schema.decodeUnknownEffect(QueryEnvelope);
      const pages = () => local(warm).pipe(Effect.flatMap(decode));
      let ready = yield* pages();
      for (let i = 0; i < 50 && ready.rows.length < 2; i++) {
        yield* Effect.sleep("100 millis");
        ready = yield* pages();
      }
      expect(ready.rows).toMatchObject([{ id: a.id }, { id: b.id }]);

      const remote = (name: string, input: Request) =>
        Effect.gen(function* () {
          const reply = yield* Effect.promise(() =>
            http(name).callTool({ name: "bus_run_query", arguments: input })
          );
          expect(reply.isError).not.toBe(true);
          return yield* decode(reply.structuredContent);
        });
      const call = (name: string, input: object) =>
        Effect.promise(() => http(name).callTool({ name, arguments: input }));
      expect((yield* call("bus_queries", {})).structuredContent).toMatchObject({
        ledger: ledger.instance,
        headT: t,
      });
      expect((yield* call("bus_peers", {})).structuredContent).toMatchObject({
        peers: [{ address: sender }],
      });
      expect(
        (yield* call("bus_history", { participant: recipient })).structuredContent
      ).toMatchObject({
        messages: [{ id: a.id }, { id: b.id }],
      });
      expect(
        (yield* call("bus_query", { query: "SELECT ?body WHERE { ?m bus:body ?body } LIMIT 1" }))
          .structuredContent
      ).toMatchObject({ name: "sparql", t, unit: "binding" });
      expect((yield* call("bus_query", { query: "ASK { ?s ?p ?o }" })).isError).toBe(true);
      const stale = yield* Effect.flip(local({ ...search, ledger: "replaced" }));
      expect(stale).toMatchObject({ code: "INVALID_QUERY", data: { code: "STALE_LEDGER" } });
      measuring = true;
      const first = yield* remote("first", search);
      expect(first).toMatchObject({
        ledger: ledger.instance,
        t,
        rows: [{ id: a.id }],
        exhausted: false,
        complete: false,
        selection: { entries: 2, truncated: false, expiresAt: expect.any(String) },
      });
      if (!first.next) throw new Error("Missing ranked continuation");
      yield* send(recipient);
      const currentHeadT = yield* ledger.end;
      expect(currentHeadT).toBeGreaterThan(t);

      // Repeating a final cursor is valid through expiry, including across clients.
      const next = { ...search, cursor: first.next };
      const changed = yield* call("bus_run_query", {
        ...next,
        args: { ...search.args, text: "different" },
      });
      expect(changed.isError).toBe(true);
      const calls = yield* Effect.forkChild(
        Effect.all([local(next), local(next), remote("second", next), remote("third", next)], {
          concurrency: "unbounded",
        })
      );
      yield* Effect.gen(function* () {
        yield* Effect.raceFirst(
          Deferred.await(full),
          Fiber.join(calls).pipe(Effect.andThen(Effect.die("Continuations bypassed the gateway")))
        );
        expect(Option.isNone(yield* pool.withPermitsIfAvailable(1)(Effect.void))).toBe(true);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      const [one, two, three, four] = yield* Fiber.join(calls);
      expect(Option.isSome(yield* pool.withPermitsIfAvailable(4)(Effect.void))).toBe(true);
      expect(rankings).toBe(1);
      expect(lookups).toBe(5);
      expect(three).toMatchObject({
        ledger: first.ledger,
        t,
        currentHeadT,
        rows: [{ id: b.id }],
        exhausted: true,
        complete: false,
        damagedTotal: 0,
        selection: first.selection,
      });
      expect(three.next).toBeUndefined();
      for (const page of [one, two, four]) expect(page).toEqual(three);
      expect(yield* ledger.end).toBe(currentHeadT);
    });
  return { layer, run, release };
}

/** Individually readable pages can still overflow the station's combined MCP reply. */
export function stationHistoryProof({
  july,
  november,
  sender,
  ledger,
}: {
  july: ModernHttp;
  november: Client;
  sender: { from: string; session: string };
  ledger: Ledger["Service"];
}) {
  return Effect.gen(function* () {
    // Only the sender's join is present. History excludes presence entries.
    const initial = yield* Effect.promise(() =>
      july.callTool({ name: "bus_history", arguments: { participant: sender.from } })
    );
    expect(initial.structuredContent).toEqual({ messages: [] });
    const messages = Array.from({ length: 203 }, () => ({
      id: Bun.randomUUIDv7(),
      ts: new Date().toISOString(),
      kind: "message" as const,
      from: sender.from,
      to: [recipient],
      body: '"'.repeat(6_870),
    }));
    // The preset fetches 200 entries at a time. Fit the first page exactly,
    // excluding origin, then cross the transport limit on the next page.
    const window = messages.slice(-200);
    const cap = 8 * 1024 * 1024 - 64 * 1024;
    const spare = cap - carrierBytes({ messages: window });
    window[0]!.body += "x".repeat(spare / 2);
    expect(carrierBytes({ messages: window })).toBe(cap);
    expect(carrierBytes({ messages })).toBeGreaterThan(8 * 1024 * 1024);
    const origin = new Origin({ host: "fixture-host", cwd: "/fixture" });
    for (const message of messages) yield* ledger.append(new Message({ ...message, origin }));

    const t = yield* ledger.end;
    const page = (cursor?: string) =>
      Effect.promise(() =>
        july.callTool({
          name: "bus_run_query",
          arguments: {
            name: "history",
            args: { direction: "backward", limit: 1 },
            ledger: ledger.instance,
            t,
            cursor,
          },
        })
      ).pipe(
        Effect.flatMap((reply) =>
          Schema.decodeUnknownEffect(QueryEnvelope)(reply.structuredContent)
        )
      );
    const first = yield* page();
    expect(first.rows).toMatchObject([{ id: messages.at(-1)?.id }]);
    if (!first.next) throw new Error("Missing history continuation");
    const later = yield* Effect.promise(() =>
      july.callTool({
        name: "bus_publish",
        arguments: { ...sender, to: ["fixture/unrelated"], body: "later" },
      })
    );
    expect(later.isError).not.toBe(true);
    const head = yield* ledger.end;
    expect(head).toBeGreaterThan(t);
    expect(yield* page(first.next)).toMatchObject({
      ledger: ledger.instance,
      t,
      currentHeadT: head,
      rows: [{ id: messages.at(-2)?.id }],
    });

    const history = (args: Record<string, unknown>) =>
      Effect.promise(() => november.callTool({ name: "bus_history", arguments: args }));
    const refused = yield* history({ participant: recipient, limit: messages.length });
    expect(refused).toMatchObject({
      isError: true,
      _meta: { "website.effect/toolError": { kind: "failure", tag: "InvalidQuery" } },
    });
    expect(refused.structuredContent).toBeUndefined();
    expect(refused.content).toMatchObject([
      {
        type: "text",
        text: expect.stringMatching(/station response limit.*bus_run_query.*history/i),
      },
    ]);
    const smaller = yield* history({ participant: recipient, limit: 2 });
    const expected = { messages: messages.slice(-2) };
    expect(smaller.structuredContent).toEqual(expected);
    expect(smaller.content).toEqual([
      { type: "text", text: JSON.stringify(smaller.structuredContent) },
    ]);
    const exact = yield* history({ participant: recipient, limit: window.length });
    expect(exact.isError).not.toBe(true);
    expect(exact.structuredContent).toEqual({ messages: window });
    expect(yield* ledger.end).toBe(head);
  });
}
