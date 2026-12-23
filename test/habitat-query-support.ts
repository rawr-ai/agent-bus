import { expect } from "bun:test";
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import type { Coordination } from "../resources/coordination/contract.ts";
import type { ModernHttp } from "../scripts/private-modern-http.ts";
import { RequestOrigin } from "../src/fluree-request-summary.ts";
import type { Ledger } from "../src/Ledger.ts";
import { QueryGateway } from "../src/Query.ts";
import { QueryEnvelope, type SavedQueryInput } from "../src/query-contract.ts";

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
    { bus, queries: { pool } }: Coordination,
    ledger: Ledger["Service"],
    http: (name: string) => ModernHttp,
    local: (input: Request) => Effect.Effect<unknown, unknown>
  ) =>
    Effect.gen(function* () {
      const sender = { address: "fixture/author", session: "query-session" };
      yield* bus.join({ ...sender, runtime: "other", cwd: process.cwd() });
      const send = (to: string) =>
        bus.publish({ from: sender.address, session: sender.session, to: [to], body: "kiwi" });
      const a = yield* send(recipient);
      yield* send("fixture/unrelated");
      const b = yield* send(recipient);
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
      expect(ready.rows).toMatchObject([{ id: a.message.id }, { id: b.message.id }]);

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
        peers: [{ address: sender.address }],
      });
      expect(
        (yield* call("bus_history", { participant: recipient })).structuredContent
      ).toMatchObject({
        messages: [{ id: a.message.id }, { id: b.message.id }],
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
        rows: [{ id: a.message.id }],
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
        rows: [{ id: b.message.id }],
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
