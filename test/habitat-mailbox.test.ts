import { expect, test } from "bun:test";
import { busService } from "@agent-bus/bus/client";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { defineApp, defineEntrypoint, defineProcessCatalog, startApp } from "@habitat-ai/sdk/app";
import { defineServerLocalPlugin, useService } from "@habitat-ai/sdk/plugins/server/local";
import { createLocalHarness } from "@habitat-ai/sdk/runtime/harnesses/local";
import { createMcpHarness } from "@habitat-ai/sdk/runtime/harnesses/mcp";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Queue, Schema } from "effect";
import { McpProtocol } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { busMcp } from "../plugins/server/mcp/bus/src/index.ts";
import { memoryProvider } from "../resources/coordination/providers/memory/index.ts";
import { coordinationResource } from "../resources/coordination/runtime.ts";
import { flureeProvider } from "../resources/store/providers/fluree/index.ts";
import { storeResource } from "../resources/store/runtime.ts";
import { modernHttp } from "../scripts/private-modern-http.ts";
import { layerFluree } from "../src/Fluree.ts";
import { RequestOrigin } from "../src/fluree-request-summary.ts";
import { Ledger } from "../src/Ledger.ts";
import { ReadResult } from "../src/mcp-tools.ts";
import type { ServeBinding } from "../src/serve-binding.ts";
import { freshLedger, insertRaw } from "./fluree-server.ts";
import { createFixtureLedger } from "./serve-binding-fixture.ts";

const inbox = "fixture/inbox";
const neighbor = "fixture/neighbor";
const sender = "fixture/sender";
const sessionFor = (address: string) => "owner-" + address;
const writer = requireResource({ resource: coordinationResource, reason: "Seed disposable mail" });
const store = requireResource({ resource: storeResource, reason: "Check durable position" });

async function fixture() {
  const config = await freshLedger("habitat-mailbox");
  const pin = await createFixtureLedger(config);
  const binding: ServeBinding = {
    version: 1,
    installation: crypto.randomUUID(),
    url: config.url,
    ledger: config.ledger,
    incarnation: pin.incarnation,
    era: 1,
    anchor: { head: pin.head, commit: pin.commit },
  };
  const events: string[] = [];
  const listening = Promise.withResolvers<URL>();
  const server = { name: "agent-bus", version: "test" };
  const held = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const done = Promise.withResolvers<Exit.Exit<void, unknown>>();
  let appends = 0;
  const existing = layerFluree(config, { existingOnly: true }).pipe(
    Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer))
  );
  const instrumented = Layer.effect(Ledger)(
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      events.push("acquired");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push("released");
        })
      );
      return Ledger.of({
        ...ledger,
        appendMailboxAck: (record, basis) =>
          Effect.gen(function* () {
            if (record.address === inbox && ++appends === 1) {
              // Pause before the write so this never holds a Fluree transaction open.
              expect(yield* RequestOrigin).toBe("bus_read");
              yield* Deferred.succeed(held, undefined);
              yield* Deferred.await(release);
            }
            return yield* ledger.appendMailboxAck(record, basis);
          }),
      });
    })
  ).pipe(Layer.provideMerge(existing));

  const local = defineServerLocalPlugin({
    capability: "mailbox",
    services: { bus: useService(busService) },
    resourceRequirements: [writer, store],
    subscribe: () => Effect.acquireRelease(Queue.sliding<void>(1), Queue.shutdown),
    run: ({ clients, resources }) =>
      Effect.gen(function* () {
        events.push("entered");
        const { bus } = resources.get(writer);
        const ledger = Context.get(resources.get(store).context, Ledger);
        for (const address of [sender, inbox, neighbor]) {
          yield* bus.join({
            address,
            runtime: "other",
            session: sessionFor(address),
            cwd: process.cwd(),
          });
        }
        const publish = (body: string) =>
          bus.publish({
            from: sender,
            session: sessionFor(sender),
            to: [inbox, neighbor],
            body,
          });
        const first = yield* publish("first");
        const queued: Array<{ address: string; messageIds: readonly string[] }> = [];
        const owner = clients.bus.withInvocation({ invocation: {} });
        const delivery = clients.bus.withInvocation({
          invocation: {
            enqueue: (entry) => {
              queued.push(entry);
            },
          },
        });
        const input = { address: inbox, session: sessionFor(inbox), readId: Bun.randomUUIDv7() };
        const url = yield* Effect.promise(() => listening.promise);
        const client = modernHttp(url, "mailbox-test", {}, server);
        const listing = yield* Effect.promise(() => client.listTools());
        expect(listing.tools.map((tool) => tool.name)).toEqual(["bus_read"]);
        const read = (session: string) =>
          Effect.promise(() =>
            client.callTool({ name: "bus_read", arguments: { ...input, session } })
          );
        const prior = yield* ledger.end;
        const refused = yield* read("other-session");
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("belongs to another session");
        expect(appends).toBe(0);
        expect(yield* ledger.end).toBe(prior);
        const reading = yield* read(input.session).pipe(Effect.forkChild);
        yield* Effect.raceFirst(
          Deferred.await(held),
          Fiber.await(reading).pipe(
            Effect.andThen(Effect.die(new Error("MCP read ended before the acknowledgement")))
          )
        );
        const waiting = yield* delivery.mailbox
          .deliver({ address: inbox })
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(yield* delivery.mailbox.deliver({ address: neighbor })).toEqual({
          status: "enqueued",
        });
        expect(queued).toEqual([{ address: neighbor, messageIds: [first.message.id] }]);
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        const reply = yield* Fiber.join(reading);
        expect(reply.isError).not.toBe(true);
        const batch = yield* Schema.decodeUnknownEffect(ReadResult)(reply.structuredContent);
        expect(reply.structuredContent).toEqual(batch);
        expect(batch.messages.map(({ id }) => id)).toEqual([first.message.id]);
        if (!batch.receipt) throw new Error("Missing read receipt");
        expect(batch.receipt.replayed).toBe(false);
        expect(yield* Fiber.join(waiting)).toEqual({ status: "idle" });
        const state = yield* ledger.mailboxAt(inbox, (yield* ledger.presenceAt()).cut);
        expect(state.status === "FOUND" && state.position).toBe(batch.receipt.through);
        const next = yield* publish("second");
        const before = yield* ledger.end;
        const replay = yield* owner.mailbox.read(input);
        expect(replay.messages).toEqual([...batch.messages]);
        expect(replay.receipt).toEqual({ ...batch.receipt, replayed: true });
        expect(yield* ledger.end).toBe(before);
        expect(appends).toBe(1);
        const fresh = yield* owner.mailbox.read({
          ...input,
          readId: replay.nextReadId,
          peek: true,
        });
        expect(fresh.messages.map(({ id }) => id)).toEqual([next.message.id]);
        expect(queued).toHaveLength(1);
      }).pipe(
        Effect.timeout("15 seconds"),
        Effect.exit,
        Effect.tap((exit) => Effect.sync(() => done.resolve(exit)))
      ),
  });
  const app = defineApp({ id: "agent-bus", plugins: [local, busMcp] });
  const { writer: processDefinition } = defineProcessCatalog({
    writer: {
      id: "writer",
      roles: ["server"],
      pluginIdentities: [{ pluginId: local.id }, { pluginId: busMcp.id }],
    },
  });
  const start = (saved: ServeBinding) =>
    startApp(
      defineEntrypoint({
        id: "server",
        app,
        process: processDefinition,
        profile: defineRuntimeProfile({
          id: "local",
          harnesses: ["local", "mcp"],
          providers: [
            providerSelection({ provider: flureeProvider(saved, instrumented) }),
            providerSelection({ provider: memoryProvider }),
          ],
        }),
        identity: {
          app: app.id,
          process: processDefinition.id,
          entrypoint: "server",
          deployment: "test",
          source: "fixture",
        },
      }),
      {
        sources: { appRoot: import.meta.dir },
        integrations: [
          { surface: "server/local", harness: createLocalHarness({ id: "local" }) },
          {
            surface: "server/mcp",
            harness: createMcpHarness({
              id: "mcp",
              ...server,
              protocols: [McpProtocol.v2026_07_28],
              transport: {
                kind: "http",
                hostname: "127.0.0.1",
                port: 0,
                path: "/mcp",
                admit: () => true,
                onListening: (url) => {
                  events.push("listening");
                  listening.resolve(url);
                },
              },
            }),
          },
        ],
        finalization: { policy: "waitForNativeStop", deadlineMs: 5000 },
      }
    );
  return { events, binding, config, start, done: done.promise, release };
}

test("Habitat shares one verified writer across owner reads and delivery", async () => {
  const { events, binding, start, done, release } = await fixture();
  const started = await start(binding);
  try {
    const outcome = await Effect.runPromise(
      Effect.promise(() => done).pipe(Effect.timeout("20 seconds"))
    );
    if (Exit.isFailure(outcome)) throw Cause.squash(outcome.cause);
    expect(events[0]).toBe("acquired");
    expect(events.slice(1).sort()).toEqual(["entered", "listening"]);
  } finally {
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await started.stop();
  }
  expect(events.slice(3)).toEqual(["released"]);
}, 30_000);

test("a wrong commit in the same ledger prevents both callers from starting", async () => {
  const { events, binding, config, start } = await fixture();
  await insertRaw(config, { "@id": "https://example.org/fixture", "https://example.org/step": 2 });
  const wrong = {
    ...binding,
    anchor: { head: binding.anchor.head + 1, commit: binding.anchor.commit },
  };
  await expect(start(wrong).then((started) => started.stop())).rejects.toThrow(
    "Cannot verify the serving binding"
  );
  expect(events).toEqual(["acquired", "released"]);
}, 30_000);
