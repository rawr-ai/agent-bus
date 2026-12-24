import { expect, test } from "bun:test";
import { layerFluree } from "@agent-bus/app/ledger";
import { QueryGateway } from "@agent-bus/store/contract";
import { Effect, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import { Ledger } from "../src/Ledger.ts";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import { freshLedger } from "./fluree-server.ts";
import { updateBulletin, updateDirectory } from "./orientation.ts";

const from = "fixture/publisher";
const join = (address: string, session: string, takeover?: string) =>
  Effect.flatMap(BusFixture, (bus) =>
    bus.join({ address, runtime: "other", session, cwd: "/workspace", takeover })
  );

// Read the four projections independently. A join on this fresh ledger only adds presence
// and mailbox facts, so any extra message, revision or witness belongs to the held write.
const projections = Effect.gen(function* () {
  const gateway = yield* QueryGateway;
  const { head } = yield* gateway.pin;
  const subjects = (type: string) =>
    gateway.jsonld(head, { select: ["?id"], where: { "@id": "?id", "@type": type } });
  return {
    pointer: yield* gateway.jsonld(head, {
      select: ["?scope", "?revision"],
      where: { "@id": "?scope", "bus:currentRevision": "?revision" },
    }),
    revisions: yield* subjects("bus:OrientationRevision"),
    witnesses: yield* subjects("bus:OrientationWitness"),
    notices: yield* subjects("bus:Message"),
  };
});

for (const [kind, takeover] of [
  ["directory", "at dispatch"],
  ["programme", "at dispatch"],
  ["programme", "before slot preparation"],
] as const) {
  test(`${kind} publication fences a takeover ${takeover} and preserves an earlier receipt`, async () => {
    const config = await freshLedger("orientation-ownership");
    let beforeUpdate: (() => Promise<unknown>) | undefined;
    // Interleave at dispatch, after even a last-moment ownership check. Require the
    // provider's response so a transport failure cannot stand in for a missed guard.
    const responses: number[] = [];
    const transport = async (input: string | Request | URL, init?: RequestInit) => {
      if (
        new URL(input instanceof Request ? input.url : input).pathname === "/v1/fluree/update" &&
        beforeUpdate
      ) {
        const before = beforeUpdate;
        beforeUpdate = undefined;
        await before();
        const response = await fetch(input, init);
        responses.push(response.status);
        return response;
      }
      return fetch(input, init);
    };
    const writer = (installation: string, send: typeof fetch) => {
      const http = FetchHttpClient.layer.pipe(
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, send))
      );
      return ManagedRuntime.make(
        layerBus(installation).pipe(Layer.provideMerge(layerFluree(config)), Layer.provide(http))
      );
    };
    const a = writer("writer-a", Object.assign(transport, { preconnect: fetch.preconnect }));
    const b = writer("writer-b", fetch);
    const publish = (session: string, operation: string, expected: string | null) => {
      const input = { from, session, operation, expected };
      return kind === "directory"
        ? updateDirectory({
            ...input,
            directory: { id: "project", name: operation, aliases: ["/workspace"], concerns: [] },
            audience: ["fixture/reader"],
          })
        : updateBulletin({ ...input, action: "publish", scope: { kind }, body: operation });
    };
    try {
      await a.runPromise(join(from, "original"));
      const holder = (await b.runPromise(Effect.flatMap(BusFixture, (bus) => bus.peers))).find(
        (peer) => peer.address === from
      )?.joinId;
      if (!holder) throw new Error("Missing publisher join");

      beforeUpdate = () => b.runPromise(join("fixture/unrelated", "unrelated"));
      const operation = Bun.randomUUIDv7();
      const original = await a.runPromise(publish("original", operation, null));
      expect(responses).toEqual([200]);
      if (original.status !== "APPLIED") throw new Error("Unrelated join blocked publication");
      const stored = await b.runPromise(projections);
      expect(stored).toEqual({
        pointer: [
          [
            kind === "directory"
              ? "urn:agent-bus:orientation:directory:project"
              : "urn:agent-bus:orientation:programme",
            operation,
          ],
        ],
        revisions: [[`urn:agent-bus:revision:${operation}`]],
        witnesses: [[`urn:agent-bus:witness:${operation}`]],
        notices: [[`urn:agent-bus:message:${original.notification.id}`]],
      });

      const transfer = () => b.runPromise(join(from, "successor", holder));
      const replacement = Bun.randomUUIDv7();
      const attempt = publish("original", replacement, operation);
      // A takeover after authorization can also precede slot resolution. The
      // provider must never prepare against the new owner's position.
      beforeUpdate = takeover === "at dispatch" ? transfer : async () => {};
      const stale = await a.runPromise(
        takeover === "at dispatch"
          ? attempt
          : attempt.pipe(
              Effect.updateService(Ledger, (ledger) => ({
                ...ledger,
                appendGuarded: (...args) =>
                  Effect.promise(transfer).pipe(
                    Effect.andThen(() => ledger.appendGuarded(...args))
                  ),
              }))
            )
      );
      expect(responses).toEqual([200, 200]);
      expect({ status: stale.status, stored: await b.runPromise(projections) }).toEqual({
        status: "UNKNOWN",
        stored,
      });
      const pin = Effect.flatMap(QueryGateway, (gateway) => gateway.pin);
      const before = await b.runPromise(pin);
      expect(
        await a.runPromise(Effect.flip(publish("original", replacement, operation)))
      ).toMatchObject({ _tag: "NotOwner" });
      const replay = await b.runPromise(publish("successor", operation, null));
      expect(replay).toMatchObject({
        status: "APPLIED",
        revision: operation,
        notification: original.notification,
      });
      expect(await b.runPromise(pin)).toEqual(before);

      // The failed replacement is still valid, including its operation id and expected revision.
      expect(await b.runPromise(publish("successor", replacement, operation))).toMatchObject({
        status: "APPLIED",
        revision: replacement,
      });
    } finally {
      await Promise.all([a.dispose(), b.dispose()]);
    }
  }, 30_000);
}
