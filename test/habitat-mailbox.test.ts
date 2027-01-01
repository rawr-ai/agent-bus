import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run as runWriter } from "@agent-bus/app/server";
import { LedgerError } from "@agent-bus/protocol/errors";
import { AckInput, AckResult, ReadResult } from "@agent-bus/protocol/mailbox";
import { BUILD } from "@agent-bus/protocol/version";
import type { VisitReport } from "@agent-bus/protocol/wake";
import { Ledger, StoreOpening } from "@agent-bus/store/contract";
import { RequestOrigin } from "@agent-bus/store/observation";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { defineApp, defineEntrypoint, defineProcessCatalog, startApp } from "@habitat-ai/sdk/app";
import { defineServerLocalPlugin } from "@habitat-ai/sdk/plugins/server/local";
import { createLocalHarness } from "@habitat-ai/sdk/runtime/harnesses/local";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { defineOpenTelemetryNodeRuntimeProvider } from "@habitat-ai/sdk/telemetry";
import { isDefinedError, ORPCError } from "@orpc/client";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Queue,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { McpClient, McpProtocol } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { writerTelemetry } from "../apps/agent-bus/runtime/telemetry.ts";
import { localHost } from "../apps/agent-bus/src/local-host.ts";
import { pairedApi } from "../plugins/server/api/paired/src/index.ts";
import { stationApi } from "../plugins/server/api/station/src/index.ts";
import { switchApi } from "../plugins/server/api/switch/src/index.ts";
import { reconcile } from "../plugins/server/local/reconcile/src/index.ts";
import { busMcp } from "../plugins/server/mcp/bus/src/index.ts";
import { memoryProvider } from "../resources/coordination/providers/memory/index.ts";
import { coordinationResource } from "../resources/coordination/runtime.ts";
import type { ServeBinding } from "../resources/installation/contract.ts";
import type { SwitchStore } from "../resources/native/contract.ts";
import { codexProvider } from "../resources/native/providers/codex/index.ts";
import { nativeResource } from "../resources/native/runtime.ts";
import { openFluree } from "../resources/store/providers/fluree/adapter.ts";
import { changesProvider, flureeProvider } from "../resources/store/providers/fluree/index.ts";
import { attachRequester } from "../resources/store/providers/fluree/wake-evidence.ts";
import { storeChanges, storeResource } from "../resources/store/runtime.ts";
import { modernHttp } from "../scripts/private-modern-http.ts";
import { contract } from "../services/bus/src/service/contract.ts";
import * as stores from "../services/bus/src/service/middleware/stores.ts";
import { mailboxRunRef } from "../services/bus/src/service/model/policy/mailbox-record.ts";
import { wakeBinding } from "../services/bus/src/service/modules/wake/model/policy/delivery.ts";
import { formatNudge } from "../services/bus/src/service/modules/wake/model/policy/index.ts";
import { makeVisitPull } from "../services/bus/src/service/modules/wake/model/policy/visits.ts";
import { fakeCodex } from "./activity-support.ts";
import { freshLedger, insertRaw } from "./fluree-server.ts";
import { cliProof } from "./habitat-cli-support.ts";
import { participantProof } from "./habitat-participant-support.ts";
import { queryProof } from "./habitat-query-support.ts";
import {
  retainedOriginProof,
  type StationFixture,
  stationCompactProof,
  stationDriverProof,
  stationHistoryClientProof,
  stationHttpProof,
  stationMailboxProof,
  stationParticipantProof,
  stationServiceProof,
  stationWriteProof,
} from "./habitat-station-support.ts";
import { verifyServeHistory } from "./installation-fixture.ts";
import { createFixtureLedger } from "./serve-binding-fixture.ts";
import { dispatchProof, type SweepProbe, sweepProof } from "./station-dispatch.ts";
import { installStationIdentity } from "./station-identity.ts";

test("Bus callers see only refusals available to their procedure", () => {
  expect(Object.keys(contract.mailbox.read["~orpc"].errorMap).sort()).toEqual([
    "INVALID_QUERY",
    "LEDGER_ERROR",
    "NOT_JOINED",
    "NOT_OWNER",
  ]);
  expect(Object.keys(contract.wake.reconcile["~orpc"].errorMap).sort()).toEqual([
    "FORBIDDEN",
    "LEDGER_ERROR",
  ]);
  // The Ledger port can refuse admission before sending even a valid leave.
  expect(Object.keys(contract.membership.leave["~orpc"].errorMap).sort()).toEqual([
    "INVALID_QUERY",
    "LEDGER_ERROR",
    "NOT_JOINED",
    "NOT_OWNER",
    "PRESENCE_CONFLICT",
  ]);
  for (const group of Object.values(contract)) {
    for (const procedure of Object.values(group)) {
      const codes = procedure["~orpc"].errorMap;
      expect(Object.hasOwn(codes, "FORBIDDEN")).toBe(
        procedure === contract.wake.reconcile ||
          procedure === contract.wake.scan ||
          procedure === contract.wake.dispatch ||
          procedure === contract.wake.switchHome
      );
      expect(Object.hasOwn(codes, "QUERY_CAPACITY")).toBe(
        procedure === contract.queries.history || procedure === contract.queries.run
      );
    }
  }
});

const inactiveCodex = { executable: "/usr/bin/false", ownerInstance: undefined };

// oRPC clients are lazy proxies. Probe the actual paths, since enumerating a proxy
// can return no keys even when a caller received the entire router.
function grantedOperations(client: object) {
  const granted: Record<string, string[]> = {};
  for (const [name, procedures] of Object.entries(contract)) {
    const group: object | undefined = Reflect.get(client, name);
    if (!group) continue;
    granted[name] = Object.keys(procedures)
      .filter((key) => typeof Reflect.get(group, key) === "function")
      .sort();
  }
  return granted;
}

const inbox = "fixture/inbox";
const neighbor = "fixture/neighbor";
const sender = "fixture/sender";
const sessionFor = (address: string) => "owner-" + address;
const writer = requireResource({
  resource: coordinationResource,
  reason: "Observe shared writer permits",
});
const originHost = requireResource({
  resource: nativeResource,
  reason: "Observe local origin lookups",
});
const store = requireResource({ resource: storeResource, reason: "Check durable position" });

const feed = requireResource({ resource: storeChanges, reason: "Observe the change subscription" });

interface Activation {
  readonly mode: "desktop" | "switch";
  readonly scenario: "failMount" | "reconcile" | "status" | "failAttach" | "remotePublisher";
  readonly effects: string[];
}

function localStore(installation: string, effects: string[]): SwitchStore {
  const home = { instanceId: "main", oldGenerationId: "g1", aliases: [], home: "/fixture" };
  const journal = new Map<string, string>();
  return {
    installation,
    defaultHome: home.home,
    enrollment: { version: 1, installation, homes: [home] },
    current: () => true,
    read: () => [...journal].map(([key, value]) => ({ key, value })),
    commit: (changes) => {
      for (const [key, value] of changes) {
        effects.push(key);
        journal.set(key, value);
      }
    },
    verified: () => undefined,
    shared: () => {
      throw new Error("Unexpected helper");
    },
    exclusive: Effect.die("Unexpected helper"),
    verifyHelper: () => false,
    retirement: () => Effect.die("Unexpected retirement"),
  };
}

function enrolledNative(
  { mode, effects, scenario }: Activation,
  installation: string,
  codex: ReturnType<typeof fakeCodex>,
  current: () => boolean
) {
  const store = localStore(installation, effects);
  const held = [{ address: inbox, session: Bun.randomUUIDv7() }];
  const routes = { version: 1, assignments: [], held };
  const options =
    mode === "desktop" ? { desktops: { store, routes, current } } : { control: { store } };
  return codexProvider({ ...inactiveCodex, ...options }, (_bin, _scope, _guard, activity) => {
    effects.push(activity ? "attach" : "ordinary");
    if (scenario === "failAttach" && effects.length === 1) throw new Error("Cannot attach home");
    return codex;
  });
}

type Scenario =
  | (StationFixture & {
      readonly dispatch?: ReturnType<typeof dispatchProof>;
      readonly probe?: SweepProbe;
    })
  | { readonly listenerRoot: string }
  | Activation
  | ReturnType<typeof queryProof>
  | "retained-local"
  | "retained-foreign"
  | "retained-unknown"
  | "authority"
  | "orientation"
  | "participant"
  | "membership"
  | "messaging"
  | "claude"
  | "observation"
  | "position";

async function newWriter() {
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
  return { config, pin, binding };
}

type WriterSeed = Awaited<ReturnType<typeof newWriter>>;

async function fixture(scenario?: Scenario, seed?: WriterSeed) {
  const activation = typeof scenario === "object" && "mode" in scenario ? scenario : undefined;
  const query = typeof scenario === "object" && "layer" in scenario ? scenario : undefined;
  const remote = typeof scenario === "object" && "stationRoot" in scenario ? scenario : undefined;
  const serving =
    typeof scenario === "object" && "listenerRoot" in scenario
      ? { role: "serve" as const, root: scenario.listenerRoot, peer: crypto.randomUUID() }
      : undefined;
  const { config, pin, binding } = seed ?? (await newWriter());
  const events: string[] = [];
  const listening = Promise.withResolvers<URL>();
  const server = { name: "agent-bus", version: BUILD };
  const held = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  const done = Promise.withResolvers<Exit.Exit<void, unknown>>();
  const ackGate = { address: inbox, held, release, reads: 0, appends: 0, finished: false };
  const observedPositions: number[] = [];
  const desktopVisits: string[] = [];
  const signals = await Effect.runPromise(Queue.unbounded<void>());
  const initial = Deferred.makeUnsafe<void>();
  const waiting = Deferred.makeUnsafe<void>();
  const canceled = Deferred.makeUnsafe<void>();
  const attempted = Deferred.makeUnsafe<void>();
  const retracted = Deferred.makeUnsafe<void>();
  const stopping = Deferred.makeUnsafe<void>();
  const codex = fakeCodex();
  let routesCurrent = true;
  let blockQueue = false;
  let disagreeOnCommit = false;
  let presenceCheck: Effect.Effect<void, LedgerError> = Effect.void;
  const native = codexProvider(inactiveCodex, () => ({
    daemon: codex.daemon,
    openQueue: codex.openQueue.pipe(
      Effect.map((queue) => ({
        ...queue,
        remove: (thread, id) =>
          queue
            .remove(thread, id)
            .pipe(
              Effect.tap((removed) =>
                removed ? Deferred.succeed(retracted, undefined) : Effect.void
              )
            ),
        list: (thread) =>
          blockQueue
            ? Deferred.succeed(stopping, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(
                  Effect.sync(() => {
                    events.push("queue-closed");
                  })
                )
              )
            : queue.list(thread),
      }))
    ),
  }));
  const existing = openFluree(config, {
    existingOnly: true,
    unfilteredHistory: serving !== undefined,
  }).pipe(Layer.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer)));
  const finalizing = Deferred.makeUnsafe<void>();
  const finish = Deferred.makeUnsafe<void>();
  const proof = { writers: 0, reads: 0 };
  let writerLedger: Ledger["Service"] | undefined;
  const instrumented = Layer.effect(StoreOpening)(
    Effect.gen(function* () {
      const opening = yield* StoreOpening;
      events.push("acquired");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          events.push("released");
        })
      );
      // Observe the real service constructor only for this physical opening.
      // Do not build a second writer in the resource to inspect the first one.
      const construct = stores.makeLedger;
      const observe = spyOn(stores, "makeLedger").mockImplementation((source, recipients) => {
        const ledger = construct(source, recipients);
        if (source.instance !== opening.instance) return ledger;
        proof.writers++;
        writerLedger = Ledger.of({
          ...ledger,
          mailboxEvidenceAt: (from, cut) =>
            !serving
              ? ledger.mailboxEvidenceAt(from, cut)
              : Effect.gen(function* () {
                  proof.reads++;
                  yield* ledger.mailboxEvidenceAt(from, cut);
                  yield* Deferred.succeed(waiting, undefined);
                  return yield* Effect.never;
                }).pipe(
                  Effect.onInterrupt(() =>
                    Deferred.succeed(finalizing, undefined).pipe(
                      Effect.andThen(Deferred.await(finish)),
                      Effect.andThen(
                        Effect.sync(() => {
                          events.push("scan-finalized");
                        })
                      )
                    )
                  )
                ),
          sourceCommitAt: (cut) =>
            disagreeOnCommit ? Effect.succeed(pin.commit) : ledger.sourceCommitAt(cut),
          presenceAt: (at) =>
            Effect.suspend(() => presenceCheck).pipe(
              Effect.andThen(ledger.presenceAt(at)),
              Effect.tap(() =>
                Effect.gen(function* () {
                  const origin = yield* RequestOrigin;
                  if (origin === "bus_read") ackGate.reads++;
                  if (origin === "codex_delivery") yield* Deferred.succeed(initial, undefined);
                })
              )
            ),
          mailboxAt: (address, cut, requireClosed) =>
            Effect.gen(function* () {
              const state = yield* ledger.mailboxAt(address, cut, requireClosed);
              if (remote?.probe?.last === address)
                yield* Deferred.succeed(remote.probe.ready, undefined);
              if (activation?.mode === "desktop" && (yield* RequestOrigin) === "codex_delivery")
                desktopVisits.push(address);
              if (scenario === "observation" && (yield* RequestOrigin) === "bus_observe_wake")
                yield* Deferred.succeed(waiting, undefined);
              if (
                address === inbox &&
                (yield* RequestOrigin) === "codex_delivery" &&
                state.status === "FOUND"
              )
                observedPositions.push(state.position);
              return state;
            }),
          appendMailboxAck: (record, basis) =>
            Effect.gen(function* () {
              const first = record.address === inbox && ++ackGate.appends === 1;
              if (first && !remote) {
                // Pause before the write so this never holds a Fluree transaction open.
                expect(yield* RequestOrigin).toBe("bus_read");
                yield* Deferred.succeed(held, undefined);
                yield* Deferred.await(release);
              }
              const status = yield* ledger.appendMailboxAck(record, basis);
              if (first && remote && !remote.writes) {
                // Lose the HTTP reply only after a real acknowledgement is durable.
                expect(status.status).toBe("APPLIED");
                yield* Deferred.succeed(held, undefined);
                yield* Deferred.await(release);
              }
              if (record.address === inbox) ackGate.finished = true;
              return status;
            }),
        });
        return writerLedger;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => observe.mockRestore()));
      return StoreOpening.of({
        ...opening,
        // Control the first two signals. Only the actual change feed can trigger the last pass.
        changes: Stream.unwrap(
          Effect.gen(function* () {
            const origin = yield* RequestOrigin;
            if (remote?.probe?.last || remote?.ordinary) return opening.changes;
            if (origin === "bus_wake") {
              if (scenario !== "claude") return opening.changes;
              // A finite feed lets an unchanged wake finish without a wall-clock timeout.
              return Stream.fromEffect(Deferred.await(release)).pipe(
                Stream.onStart(Deferred.succeed(waiting, undefined))
              );
            }
            if (origin === "bus_observe_wake") return Stream.fromEffect(Deferred.await(release));
            if (origin === "bus_wait") {
              return Stream.never.pipe(
                Stream.onStart(Deferred.succeed(waiting, undefined)),
                Stream.ensuring(Deferred.succeed(canceled, undefined))
              );
            }
            return Stream.merge(
              Stream.fromQueue(signals),
              opening.changes.pipe(Stream.filter(() => blockQueue))
            ).pipe(
              Stream.prepend([undefined]),
              Stream.ensuring(
                Effect.sync(() => {
                  events.push("unsubscribed");
                })
              )
            );
          })
        ),
      });
    })
  ).pipe(Layer.provideMerge(existing));

  const provider = query ? query.layer.pipe(Layer.provideMerge(instrumented)) : instrumented;
  const local = defineServerLocalPlugin({
    capability: "mailbox",
    // Reuse the production selections so that an overbroad plugin binding fails here too.
    services: {
      bus: busMcp.services.bus,
      resident: reconcile.services.bus,
      paired: pairedApi.services.bus,
      control: switchApi.services.bus,
    },
    resourceRequirements: [writer, store, feed, originHost],
    subscribe: () => Effect.acquireRelease(Queue.sliding<void>(1), Queue.shutdown),
    run: ({ clients, resources }) =>
      Effect.gen(function* () {
        events.push("entered");
        const { permits, pool } = resources.get(writer);
        const owner = clients.bus.withInvocation({ invocation: { actor: "interactive" } });
        const { opening, gateway } = resources.get(store);
        const ledger = writerLedger;
        if (!ledger) throw new Error("No constructed writer");
        if (!activation) yield* Deferred.await(initial);
        if (remote) {
          const url = yield* Effect.promise(() => listening.promise);
          if (remote.dispatch) return yield* remote.dispatch(clients.bus, ledger, binding);
          if (remote.prepare) {
            // Seed native holdings at the service boundary without exposing native joins over MCP.
            const { membership } = clients.bus.withInvocation({
              invocation: { actor: "interactive", installation: remote.peer },
            });
            return yield* remote.prepare(membership, ledger);
          }
          if (remote.writes) return; // The station test outlives this authority.
          return yield* stationHttpProof(
            remote,
            binding,
            modernHttp(url, "resident", {}, server),
            owner,
            ledger,
            ackGate
          );
        }
        if (
          scenario === "retained-local" ||
          scenario === "retained-foreign" ||
          scenario === "retained-unknown" ||
          scenario === "authority"
        ) {
          const residentWriter = {
            owner,
            ledger,
            native: resources.get(originHost),
            installation: binding.installation,
          };
          if (scenario !== "authority") return yield* retainedOriginProof(residentWriter, scenario);

          const remoteId = crypto.randomUUID();
          // Even a structurally compatible object cannot carry a station onto a local handle.
          const peer = { actor: "peer", installation: remoteId } as const;
          const resident = { actor: "reconcile", installation: remoteId } as const;
          const control = { actor: "switch", installation: remoteId } as const;
          expect(() => clients.bus.withInvocation({ invocation: peer })).toThrow();
          expect(() => clients.paired.withInvocation({ invocation: peer })).toThrow();
          expect(() => clients.resident.withInvocation({ invocation: resident })).toThrow();
          expect(() => clients.control.withInvocation({ invocation: control })).toThrow();

          return yield* stationServiceProof(residentWriter, clients.bus, permits, waiting, ackGate);
        }
        if (serving || activation) {
          expect(resources.get(feed)).toBe(opening.changes);
          if (serving) expect(lstatSync(join(serving.root, "scan.sock")).isSocket()).toBe(true);
          const resident = clients.resident.withInvocation({ invocation: { actor: "reconcile" } });
          const peer = clients.paired.withInvocation({ invocation: { actor: "peer" } });
          const control = clients.control.withInvocation({ invocation: { actor: "switch" } });
          expect(grantedOperations(owner)).toEqual({
            membership: ["join", "leave", "ownedAddresses", "takeover"],
            messaging: ["activity", "publish"],
            orientation: ["bulletin", "directory", "orient"],
            mailbox: ["ack", "attention", "read", "wait"],
            queries: ["history", "list", "peers", "run", "sparql"],
            wake: ["checkWakeBinding", "observeWake", "wake"],
          });
          expect(grantedOperations(resident)).toEqual({ wake: ["reconcile"] });
          expect(grantedOperations(peer)).toEqual({ wake: ["scan"] });
          expect(grantedOperations(control)).toEqual({ wake: ["switchHome"] });

          // A reachable operation still has to authorize the invocation actor.
          const wrongPeer = clients.paired.withInvocation({ invocation: { actor: "interactive" } });
          const denied = yield* Effect.flip(
            wrongPeer.wake.scan({
              from: 0,
              cut: { incarnation: pin.incarnation, head: pin.head },
              address: inbox,
              topics: [],
              commit: pin.commit,
            })
          );
          expect(isDefinedError(denied)).toBe(true);
          expect(denied).toMatchObject({ code: "FORBIDDEN" });
          const attempt = { instanceId: "main", oldGenerationId: "g1", attemptId: "first" };
          for (const actor of ["interactive", "peer", "reconcile"] as const) {
            const caller = clients.control.withInvocation({ invocation: { actor } });
            const refusal = yield* Effect.flip(
              caller.wake.switchHome({ action: "hold", ...attempt })
            );
            expect(isDefinedError(refusal)).toBe(true);
            expect(refusal).toMatchObject({ code: "FORBIDDEN" });
          }
          expect(proof.reads).toBe(0);
          if (activation) {
            // Mutating the caller's input cannot elevate an already bound client.
            const invocation: { actor: "interactive" | "reconcile" } = { actor: "interactive" };
            const wrong = clients.resident.withInvocation({ invocation });
            invocation.actor = "reconcile";
            const refusal = yield* Effect.flip(wrong.wake.reconcile({}));
            expect(isDefinedError(refusal)).toBe(true);
            expect(refusal).toMatchObject({ code: "FORBIDDEN" });
            const holding = { address: inbox, session: sessionFor(inbox) };
            expect(yield* Effect.flip(owner.wake.observeWake(holding))).toMatchObject({
              code: "NOT_JOINED",
            });
            expect(activation.effects).toEqual([]);
            const expected = activation.mode === "desktop" ? ["@desktops", "ordinary"] : ["attach"];
            if (activation.scenario === "status" || activation.scenario === "failAttach") {
              const status = () => control.wake.switchHome({ action: "status", ...attempt });
              const result = activation.scenario === "failAttach" ? {} : attempt;
              expect(yield* status()).toEqual({ ...result, phase: "unknown" });
              expect(yield* status()).toEqual({ ...result, phase: "unknown" });
            } else yield* resident.wake.reconcile({});
            expect(activation.effects).toEqual(expected);
            yield* resident.wake.reconcile({});
            expect(activation.effects).toEqual(expected);
            if (activation.mode === "desktop") {
              const remote = clients.bus.withInvocation({
                invocation: { actor: "interactive", installation: crypto.randomUUID() },
              });
              const publishing = activation.scenario === "remotePublisher" ? remote : owner;
              const publisher = { address: sender, session: sessionFor(sender) };
              yield* publishing.membership.join({ ...publisher, runtime: "other", cwd: "/repo" });
              const send = Effect.fnUntraced(function* (
                address: string,
                destination: typeof owner
              ) {
                const recipient = { address, session: Bun.randomUUIDv7() };
                yield* destination.membership.join({
                  ...recipient,
                  runtime: "codex",
                  codexThreadId: recipient.session,
                  cwd: "/repo",
                });
                const { id } = yield* publishing.messaging.publish({
                  from: sender,
                  session: publisher.session,
                  to: [address],
                  body: "ordinary delivery",
                });
                return { recipient, id };
              });
              // A direct hint promotes a resident recipient and preserves its ordinary slot.
              for (const address of ["fixture/earlier", "fixture/middle"]) {
                const session = Bun.randomUUIDv7();
                yield* owner.membership.join({
                  address,
                  session,
                  runtime: "codex",
                  codexThreadId: session,
                  cwd: "/repo",
                });
              }
              const foreign = yield* send("fixture/remote", remote);
              const before = yield* send(neighbor, owner);
              // Sampling suppresses only recipients already noted by a direct hint.
              if (!ledger.recentRecipients) throw new Error("Missing recipient sample");
              const sample = yield* ledger.recentRecipients;
              expect(sample).toContain(foreign.recipient.address);
              expect(sample).not.toContain(neighbor);
              yield* resident.wake.reconcile({});
              expect(desktopVisits).toEqual([
                "fixture/earlier",
                neighbor,
                "fixture/middle",
                neighbor,
              ]);
              expect(codex.waiting(foreign.recipient.session)).toEqual([]);
              expect(codex.waiting(before.recipient.session)).toEqual([formatNudge(neighbor)]);
              expect(codex.state.opened).toBe(1);
              expect(codex.adds()).toBe(1);

              // A fresh peer has no previous nudge or retry delay to hide a stale inventory.
              routesCurrent = false;
              const after = yield* send("fixture/after", owner);
              yield* resident.wake.reconcile({});
              expect(codex.state.opened).toBe(1);
              expect(codex.adds()).toBe(1);
              expect(yield* owner.mailbox.read(after.recipient)).toMatchObject({
                messages: [{ id: after.id }],
              });
            }
            return;
          }
          expect(yield* gateway.pin).toEqual({
            head: yield* ledger.end,
            incarnation: ledger.instance,
          });
          return;
        }
        if (scenario === "position") {
          const resident = clients.resident.withInvocation({ invocation: { actor: "reconcile" } });
          const refused = Effect.fail(new LedgerError({ message: "retryable" }));
          presenceCheck = refused;
          const retry = yield* Effect.flip(resident.wake.reconcile({}));
          expect(isDefinedError(retry)).toBe(true);
          expect(retry).toMatchObject({ code: "LEDGER_ERROR", message: "retryable" });

          // Concurrent reads can both fail. The bridge still serves the first refusal.
          presenceCheck = Effect.failCause(
            Cause.combine(
              Cause.fail(new LedgerError({ message: "first" })),
              Cause.fail(new LedgerError({ message: "second" }))
            )
          );
          const concurrent = yield* Effect.flip(resident.wake.reconcile({}));
          expect(isDefinedError(concurrent)).toBe(true);
          expect(concurrent).toMatchObject({ code: "LEDGER_ERROR", message: "first" });

          // Neither a defect with a declared code nor a failed cleanup can authorize a retry.
          const defect = Effect.die(new ORPCError("LEDGER_ERROR", { message: "private" }));
          for (const failure of [defect, refused.pipe(Effect.ensuring(defect))]) {
            presenceCheck = failure;
            const unexpected = yield* Effect.flip(resident.wake.reconcile({}));
            expect(isDefinedError(unexpected)).toBe(false);
            expect(unexpected.message).not.toContain("private");
          }
          presenceCheck = Effect.void;

          const holder = { address: inbox, session: sessionFor(inbox) };
          const joined = yield* owner.membership.join({
            ...holder,
            runtime: "other",
            cwd: "/repo",
          });
          const { cut } = yield* ledger.presenceAt();
          expect(cut.head).toBeGreaterThan(joined.cursor);
          expect((yield* owner.mailbox.read(holder)).messages).toEqual([]);

          const observer = clients.bus.withInvocation({ invocation: { actor: "interactive" } });
          // Only the independent commit check disagrees. The tip still advertises the same CID.
          disagreeOnCommit = true;
          expect(yield* Effect.flip(observer.wake.observeWake(holder))).toMatchObject({
            code: "LEDGER_ERROR",
            message: expect.stringContaining("native commit"),
          });
          disagreeOnCommit = false;
          expect(yield* observer.wake.observeWake(holder)).toMatchObject({
            ready: false,
            news: false,
            observationCut: cut,
          });
          expect(yield* ledger.end).toBe(cut.head);
          expect(yield* ledger.mailboxAt(inbox, cut)).toMatchObject({
            status: "FOUND",
            position: joined.cursor,
          });
          return;
        }
        if (scenario === "observation" || scenario === "claude") {
          const holder = { address: inbox, session: sessionFor(inbox) };
          const join = { ...holder, runtime: "claude", cwd: "/repo" } as const;
          yield* owner.membership.join(join);
          yield* owner.membership.join({
            address: sender,
            session: sessionFor(sender),
            runtime: "other",
            cwd: "/repo",
          });
          const { wake } = clients.bus.withInvocation({ invocation: { actor: "interactive" } });
          const publish = (body: string) =>
            owner.messaging.publish({
              from: sender,
              session: sessionFor(sender),
              to: [inbox],
              body,
            });
          if (scenario === "claude") {
            const hook = { session: holder.session };
            const quiet = { owns: true, addresses: [], superseded: false };
            const ring = { ...quiet, addresses: [inbox] };
            const older = yield* wake.wake(hook).pipe(Effect.forkChild);
            yield* Deferred.await(waiting);
            const newer = yield* owner.wake.wake(hook).pipe(Effect.forkChild);
            expect(yield* Fiber.join(older)).toEqual({ ...quiet, superseded: true });
            yield* Deferred.succeed(release, undefined);
            expect(yield* Fiber.join(newer)).toEqual(quiet);

            const first = yield* publish("first");
            const second = yield* publish("second");
            if (!first.id || !second.id) throw new Error("Missing Claude inbox publish id");
            expect(yield* owner.wake.wake(hook)).toEqual(ring);
            expect(yield* wake.wake(hook)).toEqual(quiet);
            const partial = yield* owner.mailbox.read({ ...holder, limit: 1 });
            expect(partial.messages.map(({ id }) => id)).toEqual([first.id]);
            expect(yield* wake.wake(hook)).toEqual(ring);
            const remaining = yield* owner.mailbox.read({ ...holder, peek: true });
            expect(remaining.messages.map(({ id }) => id)).toEqual([second.id]);
            return;
          }
          // After the initial snapshot takes the address permit, replay starts a different
          // run for the same session. Only then let the wait see a change.
          const pending = yield* wake
            .observeWake({ ...holder, timeoutSeconds: 30 })
            .pipe(Effect.flip, Effect.forkChild);
          yield* Deferred.await(waiting);
          const replay = yield* owner.membership.join({ ...join, replay: true });
          const sent = yield* publish("after replay");
          if (!sent.id) throw new Error("Missing publish id");
          const head = yield* ledger.end;
          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(pending)).toMatchObject({
            code: "INVALID_QUERY",
            message: expect.stringContaining("binding is stale"),
          });
          const captured = yield* wake.observeWake(holder);
          if (!captured.nextCoverage) throw new Error("Missing wake coverage");
          expect(captured).toMatchObject({
            ready: true,
            news: true,
            nextCoverage: { cursor: replay.cursor, rung: [sent.id] },
          });
          const check = { ...holder, expectedBinding: captured.binding };
          expect((yield* wake.checkWakeBinding(check)).binding).toEqual(captured.binding);
          expect(
            yield* wake.observeWake({ ...check, previousCoverage: captured.nextCoverage })
          ).toMatchObject({ ready: true, news: false });
          // Caller-retained coverage cannot consume Claude's wake or the owner's unread mail.
          expect((yield* owner.wake.wake({ session: holder.session })).addresses).toEqual([inbox]);
          expect((yield* owner.mailbox.read({ ...holder, peek: true })).messages).toMatchObject([
            { id: sent.id },
          ]);
          expect(yield* ledger.end).toBe(head);
          return;
        }
        if (scenario === "membership") {
          const member = {
            address: inbox,
            session: "original",
            runtime: "other",
            cwd: "/repo",
          } as const;
          const before = yield* ledger.end;
          const joined = yield* owner.membership.join({ ...member, topics: ["#review"] });
          expect(joined.cursor).toBe(before);
          const renewed = yield* owner.membership.join(member);
          expect(renewed).toMatchObject({ cursor: before, topics: ["review"] });
          const { cut, entries } = yield* ledger.presenceAt();
          expect(cut.head).toBe(before + 2);
          const [first, latest] = entries;
          if (!first || !latest) throw new Error("Missing join or renewal");
          expect(latest.presence?.rejoinOf).toBe(first.id);
          expect(yield* ledger.mailboxAt(inbox, cut)).toMatchObject({
            status: "FOUND",
            current: {
              t: before + 1,
              record: { kind: "start", origin: "join", operation: first.id },
            },
          });

          // The first join still identifies the run, but only the renewal can authorize takeover.
          const claim = { ...member, session: "successor", replay: true };
          const stale = yield* Effect.flip(
            owner.membership.takeover({ ...claim, holder: first.id })
          );
          expect(isDefinedError(stale)).toBe(true);
          expect(stale).toMatchObject({ code: "NOT_OWNER", data: { address: inbox } });
          expect(yield* ledger.end).toBe(cut.head);
          const taken = yield* owner.membership.takeover({ ...claim, holder: latest.id });
          expect(taken).toMatchObject({ cursor: 0, topics: [] });
          const after = yield* ledger.presenceAt();
          expect(after.cut.head).toBe(cut.head + 1);
          const successor = after.entries.at(-1);
          if (!successor) throw new Error("Missing takeover");
          expect(successor.presence).toMatchObject({
            session: claim.session,
            takeover: latest.id,
          });
          expect(yield* ledger.mailboxAt(inbox, after.cut)).toMatchObject({
            status: "FOUND",
            position: 0,
            current: {
              t: after.cut.head,
              record: {
                kind: "start",
                origin: "replay",
                previous: first.id,
                runRef: mailboxRunRef(successor.id),
                operation: successor.id,
              },
            },
          });
          expect(
            yield* Effect.flip(owner.membership.leave({ address: inbox, session: member.session }))
          ).toMatchObject({ code: "NOT_OWNER" });
          expect(yield* ledger.end).toBe(after.cut.head);
          return;
        }
        if (scenario === "messaging") {
          for (const address of [sender, inbox]) {
            yield* owner.membership.join({
              address,
              session: sessionFor(address),
              runtime: "other",
              cwd: "/repo",
              topics: ["review"],
            });
          }
          const command = {
            address: inbox,
            session: sessionFor(inbox),
            operation: Bun.randomUUIDv7(),
            activity: "inactive" as const,
          };
          const receipt = yield* owner.messaging.activity(command);
          const before = yield* ledger.end;
          expect(receipt).toMatchObject({
            status: "APPLIED",
            activity: "inactive",
            cut: { head: before },
          });
          const draft = {
            from: sender,
            session: sessionFor(sender),
            operation: Bun.randomUUIDv7(),
            to: ["#review"],
            body: "Review",
            pierce: "all" as const,
          };
          const preview = yield* owner.messaging.publish(draft);
          expect(preview).toEqual({
            status: "NOT_SENT",
            bypass: [inbox],
            digest: expect.any(String),
          });
          expect(yield* ledger.end).toBe(before);
          if (!preview.digest) throw new Error("Missing confirmation digest");
          const confirmed = { ...draft, confirm: preview.digest };
          const sent = yield* owner.messaging.publish(confirmed);
          expect(sent).toMatchObject({ id: draft.operation, ts: expect.any(String) });
          expect(yield* ledger.readEntry(draft.operation)).toMatchObject({
            status: "FOUND",
            message: { pierce: [inbox] },
          });

          // Neither retry should recompute its answer from the now-active inbox.
          const active = { ...command, activity: "active" as const };
          expect(
            yield* owner.messaging.activity({ ...active, operation: Bun.randomUUIDv7() })
          ).toMatchObject({ status: "APPLIED", activity: "active" });
          const after = yield* ledger.end;
          expect(after).toBe(before + 2);
          expect(yield* owner.messaging.activity(command)).toEqual(receipt);
          expect(yield* owner.messaging.publish(confirmed)).toEqual({ ...sent, replayed: true });

          // A changed command returns a receipt. An unconfirmed retry fails the service call.
          expect(yield* owner.messaging.activity(active)).toEqual({
            status: "IDENTITY_MISMATCH",
            operation: command.operation,
          });
          const mismatch = yield* Effect.flip(owner.messaging.publish(draft));
          expect(isDefinedError(mismatch)).toBe(true);
          expect(mismatch).toMatchObject({
            code: "INVALID_QUERY",
            data: { code: "IDENTITY_MISMATCH" },
          });
          expect(yield* ledger.end).toBe(after);
          return;
        }
        if (scenario === "orientation") {
          const publisher = {
            address: sender,
            session: sessionFor(sender),
            runtime: "other",
            cwd: "/repo",
          } as const;
          yield* owner.membership.join(publisher);
          const registration = {
            from: sender,
            session: publisher.session,
            operation: Bun.randomUUIDv7(),
            expected: null,
            directory: { id: "project", name: "Project", aliases: ["/repo"], concerns: [] },
            audience: [inbox],
          };
          expect(yield* owner.orientation.directory(registration)).toMatchObject({
            status: "APPLIED",
            revision: registration.operation,
          });
          const command = {
            from: sender,
            session: publisher.session,
            operation: Bun.randomUUIDv7(),
            expected: null,
            scope: { kind: "programme" },
            action: "publish",
            body: "Current handoff",
          } as const;
          const receipt = yield* owner.orientation.bulletin(command);
          expect(receipt).toMatchObject({ status: "APPLIED", revision: command.operation });
          const reader = clients.bus.withInvocation({ invocation: { actor: "interactive" } });
          const joined = yield* reader.membership.join({
            address: inbox,
            session: sessionFor(inbox),
            runtime: "other",
            cwd: "/repo",
            orient: true,
          });
          const end = yield* ledger.end;
          const result = yield* reader.orientation.orient({ cwd: "/repo" });
          // Each read evaluates expiry at its own instant. Compare the selected revision and cut.
          const expected = {
            status: "COMPLETE",
            cut: { head: end },
            selection: { state: "SELECTED", basis: "alias", directory: "project" },
            directory: { revision: registration.operation },
            programme: { body: command.body, revision: command.operation },
          };
          expect(result).toMatchObject(expected);
          expect(joined.orientation).toMatchObject(expected);
          const replay = yield* reader.orientation.bulletin(command);
          expect(replay).toMatchObject({ status: "APPLIED", revision: command.operation });
          if (receipt.status !== "APPLIED" || replay.status !== "APPLIED")
            throw new Error("Missing orientation receipt");
          expect(replay.notification).toEqual(receipt.notification);
          expect(yield* ledger.end).toBe(end);

          // A lookup at the join cut must still resolve the alias after it moves.
          const replacement = Bun.randomUUIDv7();
          expect(
            yield* owner.orientation.directory({
              ...registration,
              operation: replacement,
              expected: registration.operation,
              directory: { ...registration.directory, aliases: ["/elsewhere"] },
            })
          ).toMatchObject({ status: "APPLIED", revision: replacement });
          const head = yield* ledger.end;
          expect(head).toBeGreaterThan(end);
          expect(
            yield* reader.queries.run({
              name: "orientation_directories",
              args: { cwd: "/repo" },
              t: end,
            })
          ).toMatchObject({
            t: end,
            currentHeadT: head,
            complete: true,
            rows: [{ id: "project", name: "Project", revision: registration.operation }],
          });
          expect(yield* ledger.end).toBe(head);
          return;
        }
        if (scenario === "participant") {
          const url = yield* Effect.promise(() => listening.promise);
          const before = yield* ledger.end;
          const injected = {
            address: "fixture/reader",
            session: "reader-other",
            runtime: "claude" as const,
            cwd: "/workspace/project",
            takeover: "untrusted",
            restartPosition: true,
          };
          const malformed = yield* Effect.flip(owner.membership.join(injected));
          expect(isDefinedError(malformed)).toBe(false);
          expect(malformed).toMatchObject({
            code: "BAD_REQUEST",
          });
          // JSON Schema cannot express every Effect refinement. A malformed
          // operation id must fail before the writer checks publisher ownership.
          expect(
            yield* Effect.flip(
              owner.orientation.bulletin({
                from: "fixture/publisher",
                session: "publisher-session",
                operation: "invalid",
                expected: null,
                scope: { kind: "programme" },
                action: "publish",
                body: "Fixture",
              })
            )
          ).toMatchObject({ code: "INVALID_QUERY" });
          expect(yield* ledger.end).toBe(before);
          yield* participantProof(modernHttp(url, "participant-test", {}, server));
          return yield* cliProof(url, ledger);
        }
        if (query) {
          const url = yield* Effect.promise(() => listening.promise);
          const sender = { address: "fixture/author", session: "query-session" };
          yield* owner.membership.join({ ...sender, runtime: "other", cwd: process.cwd() });
          return yield* query.run(
            pool,
            sender.address,
            (to) =>
              owner.messaging.publish({
                from: sender.address,
                session: sender.session,
                to: [to],
                body: "kiwi",
              }),
            ledger,
            (name) => modernHttp(url, name, { connection: "close" }, server),
            (input) => owner.queries.run(input)
          );
        }
        // Observe the real permit before and after acquisition. An ACK is paused
        // under the inbox permit while a second address can still make progress.
        const exclusive = permits.exclusive;
        const observing = Deferred.makeUnsafe<void>();
        const caughtUp = Deferred.makeUnsafe<void>();
        let deliveries = 0;
        const earlyEntries: string[] = [];
        const observed: typeof exclusive = (address) => {
          const enter = exclusive(address);
          return <A, E, R>(work: Effect.Effect<A, E, R>) =>
            Effect.gen(function* () {
              if (address !== inbox) return yield* enter(work);
              const origin = yield* RequestOrigin;
              if (origin !== "bus_attention" && origin !== "codex_delivery")
                return yield* enter(work);
              yield* Deferred.succeed(
                origin === "bus_attention" ? observing : attempted,
                undefined
              );
              const result = yield* enter(
                Effect.suspend(() => {
                  if (!ackGate.finished) earlyEntries.push(origin);
                  return work;
                })
              );
              if (origin === "codex_delivery" && ++deliveries === 2)
                yield* Deferred.succeed(caughtUp, undefined);
              return result;
            });
        };
        Object.assign(permits, { exclusive: observed });
        // The sweep visits peers serially in join order.
        for (const address of [sender, neighbor, inbox]) {
          yield* owner.membership.join({
            address,
            ...(address === sender
              ? { runtime: "other" as const }
              : { runtime: "codex" as const, codexThreadId: sessionFor(address) }),
            session: sessionFor(address),
            cwd: process.cwd(),
          });
        }
        const publish = (body: string) =>
          owner.messaging.publish({
            from: sender,
            session: sessionFor(sender),
            to: [inbox, neighbor],
            body,
          });
        const first = yield* publish("first");
        if (!first.id) throw new Error("Missing first publish id");
        const wrongResident = clients.resident.withInvocation({
          invocation: { actor: "interactive" },
        });
        const forbidden = yield* Effect.flip(wrongResident.wake.reconcile({}));
        expect(isDefinedError(forbidden)).toBe(true);
        expect(forbidden).toMatchObject({ code: "FORBIDDEN" });
        const input = { address: inbox, session: sessionFor(inbox), readId: Bun.randomUUIDv7() };
        const url = yield* Effect.promise(() => listening.promise);
        const client = modernHttp(url, "mailbox-test", {}, server);
        const listing = yield* Effect.promise(() => client.listTools());
        expect(listing.tools.map((tool) => tool.name).sort()).toEqual([
          "bus_ack",
          "bus_activity",
          "bus_attention",
          "bus_bulletin",
          "bus_check_wake_binding",
          "bus_directory",
          "bus_history",
          "bus_join",
          "bus_leave",
          "bus_observe_wake",
          "bus_orient",
          "bus_owned_addresses",
          "bus_peers",
          "bus_publish",
          "bus_queries",
          "bus_query",
          "bus_read",
          "bus_run_query",
          "bus_takeover",
          "bus_wait",
          "bus_wake",
        ]);
        const read = (session: string) =>
          Effect.promise(() =>
            client.callTool({ name: "bus_read", arguments: { ...input, session } })
          );
        const prior = yield* ledger.end;
        const extra = { ...input, peek: true, takeover: true };
        expect(yield* Effect.flip(owner.mailbox.read(extra))).toMatchObject({
          code: "BAD_REQUEST",
        });
        const refused = yield* read("other-session");
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain("belongs to another session");
        expect(ackGate.appends).toBe(0);
        expect(yield* ledger.end).toBe(prior);
        const reading = yield* read(input.session).pipe(Effect.forkChild);
        yield* Effect.raceFirst(
          Deferred.await(held),
          Fiber.await(reading).pipe(
            Effect.andThen(Effect.die(new Error("MCP read ended before the acknowledgement")))
          )
        );
        yield* Queue.offer(signals, undefined);
        yield* Deferred.await(attempted);
        const focus = yield* owner.mailbox
          .attention({ address: inbox, session: input.session })
          .pipe(Effect.forkChild);
        yield* Deferred.await(observing);
        expect(codex.waiting(sessionFor(neighbor))).toEqual([formatNudge(neighbor)]);
        expect(codex.waiting(sessionFor(inbox))).toEqual([]);
        const other = yield* owner.mailbox.read({
          address: neighbor,
          session: sessionFor(neighbor),
          readId: Bun.randomUUIDv7(),
        });
        expect(other.messages.map(({ id }) => id)).toEqual([first.id]);
        expect(deliveries).toBe(0);
        expect(focus.pollUnsafe()).toBeUndefined();
        // A signal arriving during the blocked pass must survive until that pass finishes.
        yield* Queue.offer(signals, undefined);
        yield* Deferred.succeed(release, undefined);
        const reply = yield* Fiber.join(reading);
        expect((yield* Fiber.join(focus)).items).toEqual([]);
        expect(reply.isError).not.toBe(true);
        const batch = yield* Schema.decodeUnknownEffect(ReadResult)(reply.structuredContent);
        expect(reply.structuredContent).toEqual(batch);
        expect(batch.messages.map(({ id }) => id)).toEqual([first.id]);
        if (!batch.receipt) throw new Error("Missing read receipt");
        expect(batch.receipt.replayed).toBe(false);
        yield* Deferred.await(retracted);
        yield* Deferred.await(caughtUp);
        expect(earlyEntries).toEqual([]);
        expect(observedPositions).toEqual([batch.receipt.through, batch.receipt.through]);
        expect(codex.waiting(sessionFor(neighbor))).toEqual([]);
        expect(codex.waiting(sessionFor(inbox))).toEqual([]);
        expect(codex.adds()).toBe(1);
        const state = yield* ledger.mailboxAt(inbox, (yield* ledger.presenceAt()).cut);
        expect(state.status === "FOUND" && state.position).toBe(batch.receipt.through);
        // Prove the server-side waiter leaves while the app and its other subscription stay up.
        const emptyHead = yield* ledger.end;
        const address = { address: inbox, session: input.session };
        yield* Effect.gen(function* () {
          const transport = yield* McpClient.http({
            url: url.href,
            protocol: McpProtocol.v2026_07_28,
          });
          const caller = yield* McpClient.make({ name: "cancel-test", version: "1" }).pipe(
            Effect.provideService(McpClient.Transport, transport)
          );
          const tool = (yield* caller.listTools()).find(({ name }) => name === "bus_wait");
          if (!tool) throw new Error("Wait tool missing");
          const wait = yield* caller
            .callTool({ tool, arguments: { ...address, timeoutSeconds: 30 } })
            .pipe(Effect.forkChild);
          yield* Effect.raceFirst(
            Deferred.await(waiting),
            Fiber.join(wait).pipe(Effect.andThen(Effect.die("Wait ended before subscription")))
          );
          yield* Fiber.interrupt(wait);
          yield* Deferred.await(canceled).pipe(Effect.timeout("2 seconds"));
        }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer));
        expect(yield* ledger.end).toBe(emptyHead);
        blockQueue = true;
        const next = yield* publish("second");
        if (!next.id) throw new Error("Missing second publish id");
        yield* Deferred.await(stopping).pipe(Effect.timeout("4 seconds"));
        const before = yield* ledger.end;
        const replay = yield* owner.mailbox.read(input);
        expect(replay.messages).toEqual([...batch.messages]);
        expect(replay.receipt).toEqual({ ...batch.receipt, replayed: true });
        expect(yield* ledger.end).toBe(before);
        expect(ackGate.appends).toBe(1);
        const fresh = yield* owner.mailbox.read({
          ...input,
          readId: replay.nextReadId,
          peek: true,
        });
        expect(fresh.messages.map(({ id }) => id)).toEqual([next.id]);
        const call = (name: string, args: object) =>
          Effect.promise(() => client.callTool({ name, arguments: args }));
        const attention = yield* call("bus_attention", address);
        expect(attention.structuredContent).toMatchObject({
          items: [{ reason: "direct", message: { id: next.id } }],
        });
        const ack = yield* Schema.decodeUnknownEffect(AckInput)({
          ...address,
          receipt: fresh.receipt,
        });
        const served = ack.receipt.served;
        const tampered = yield* call("bus_ack", {
          ...address,
          receipt: { ...ack.receipt, served: { ...served, count: served.count + 1 } },
        });
        expect(tampered.isError).toBe(true);
        expect(yield* ledger.end).toBe(before);
        const recorded = yield* Schema.decodeUnknownEffect(AckResult)(
          (yield* call("bus_ack", ack)).structuredContent
        );
        expect(recorded.receipt.replayed).toBe(false);
        const confirmed = yield* ledger.end;
        expect(confirmed).toBe(before + 1);
        expect((yield* owner.mailbox.ack(ack)).receipt).toEqual({
          ...recorded.receipt,
          replayed: true,
        });
        const waited = yield* call("bus_wait", {
          ...address,
          readId: ack.receipt.readId,
          timeoutSeconds: 0,
        });
        expect(waited.structuredContent).toMatchObject({
          messages: fresh.messages,
          receipt: { replayed: true },
        });
        expect(
          (yield* call("bus_wait", { ...address, timeoutSeconds: 0 })).structuredContent
        ).toMatchObject({ messages: [] });
        expect(yield* ledger.end).toBe(confirmed);
      }).pipe(
        Effect.scoped,
        Effect.timeout("15 seconds"),
        Effect.exit,
        Effect.tap((exit) => Effect.sync(() => done.resolve(exit)))
      ),
  });
  const host = localHost(0, Deferred.makeUnsafe<void>(), undefined, {
    station: remote && {
      root: remote.stationRoot,
      dispatch: remote.dispatch !== undefined || remote.ordinary === true,
      peer: remote.peer,
      binding,
    },
    onListening(url) {
      if (!serving) events.push("listening");
      if (activation?.scenario === "failMount") throw new Error("Controlled MCP mount failure");
      listening.resolve(url);
    },
  });
  // The activation cases drive the first reconciliation through the managed handle.
  const background = activation ? [] : [reconcile];
  const app = defineApp({
    id: "agent-bus",
    plugins: [local, ...background, busMcp, pairedApi, stationApi, switchApi],
  });
  const { writer: processDefinition } = defineProcessCatalog({
    writer: {
      id: "writer",
      roles: ["server"],
      pluginIdentities: [
        { pluginId: local.id },
        ...background.map(({ id }) => ({ pluginId: id })),
        { pluginId: busMcp.id },
        { pluginId: pairedApi.id },
        { pluginId: stationApi.id },
        { pluginId: switchApi.id },
      ],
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
          configSources: [{ kind: "memory" }],
          providers: [
            providerSelection({
              provider: defineOpenTelemetryNodeRuntimeProvider({
                releaseDeadline: () => ({
                  deadlineMonotonicMilliseconds: performance.now() + 1500,
                }),
              }),
              config: { kind: "runtime.config", key: "telemetry" },
            }),
            providerSelection({
              provider: flureeProvider([saved, provider, verifyServeHistory(saved), serving]),
            }),
            providerSelection({ provider: changesProvider }),
            providerSelection({ provider: memoryProvider(Effect.never) }),
            providerSelection({
              provider: activation
                ? enrolledNative(activation, binding.installation, codex, () => routesCurrent)
                : native,
            }),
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
        sources: { appRoot: import.meta.dir, memory: { telemetry: writerTelemetry(undefined) } },
        integrations: [
          { surface: "server/local", harness: createLocalHarness({ id: "local" }) },
          { surface: "server/mcp", harness: host },
          { surface: "server/api", harness: host },
        ],
        finalization: { policy: "waitForNativeStop", deadlineMs: 5000 },
      }
    );
  return {
    events,
    binding,
    config,
    start,
    done: done.promise,
    stationLedger: () => {
      if (!remote?.writes || !writerLedger) throw new Error("Missing station writer");
      return writerLedger;
    },
    release,
    codex,
    instrumented,
    initial,
    proof,
    waiting,
    finalizing,
    finish,
    appends: () => ackGate.appends,
    request: () =>
      Effect.gen(function* () {
        if (!serving) throw new Error("Expected paired fixture");
        const peer = yield* attachRequester(
          { instance: binding.incarnation, history: { unfiltered: true } },
          { ...binding, installation: serving.peer },
          { root: serving.root, role: "request", peer: binding.installation }
        );
        return yield* peer.remoteWakeScan(
          {
            from: 0,
            cut: { incarnation: pin.incarnation, head: pin.head },
            address: inbox,
            topics: [],
          },
          pin.commit,
          "test basis"
        );
      }),
  };
}

async function exercise(scenario?: Scenario, seed?: WriterSeed) {
  const { events, binding, start, done, release, codex, proof } = await fixture(scenario, seed);
  const started = await start(binding);
  try {
    const outcome = await Effect.runPromise(
      Effect.promise(() => done).pipe(Effect.timeout("20 seconds"))
    );
    if (Exit.isFailure(outcome)) throw Cause.squash(outcome.cause);
    expect(proof.writers).toBe(1);
    expect(events[0]).toBe("acquired");
    expect(events.slice(1).sort()).toEqual(["entered", "listening"]);
  } finally {
    await Effect.runPromise(Deferred.succeed(release, undefined));
    if (typeof scenario === "object" && "release" in scenario)
      await Effect.runPromise(Deferred.succeed(scenario.release, undefined));
    await started.stop();
  }
  return { events, codex };
}

async function withDispatch(run: (remote: StationFixture) => Promise<void>) {
  const stationRoot = mkdtempSync("/tmp/bus-dispatch-");
  try {
    const peer = crypto.randomUUID();
    installStationIdentity(stationRoot);
    writeFileSync(join(stationRoot, peer + ".key"), randomBytes(32).toString("hex"), {
      mode: 0o600,
    });
    await run({ stationRoot, peer });
  } finally {
    rmSync(stationRoot, { recursive: true, force: true });
  }
}

test(
  "an open station action survives authority restart and a lost retirement reply",
  () =>
    withDispatch(async (remote) => {
      const scenario = { ...remote, dispatch: dispatchProof(remote, localStore(remote.peer, [])) };
      const seed = await newWriter();
      await exercise(scenario, seed);
      expect(existsSync(join(remote.stationRoot, "bus.sock"))).toBe(false);
      await exercise(scenario, seed);
    }),
  45_000
);

const stationPeer = (session: string) => ({
  address: `codex/${session}`,
  joinId: session,
  presence: {
    runtime: "codex" as const,
    status: "joined" as const,
    topics: [],
    installation: "station",
    session,
    codexThreadId: session,
  },
});

test.each([
  ["a slow peer", true, "IDLE"],
  ["a slow peer", false, "UNKNOWN"],
  ["a wedged peer", true, "IDLE"],
  ["a wedged peer", false, "UNKNOWN"],
  ["a single-peer timeout", true, "UNKNOWN"],
] as const)(
  "a station sweep offers slow pending mail in one inspection after %s (wait=%s)",
  (first, wait, expected) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const subscriber = stationPeer("pending");
        const binding = wakeBinding(subscriber, { head: 2, incarnation: "ledger" });
        const peers =
          first === "a single-peer timeout" ? [subscriber] : [stationPeer("first"), subscriber];
        const started: string[] = [];
        const pull = makeVisitPull(
          { localPeers: Effect.succeed(peers) },
          (address, select) =>
            Effect.gen(function* () {
              started.push(address);
              if (started.length === 1) {
                if (first !== "a slow peer") return yield* Effect.never;
                yield* Effect.sleep("9 seconds");
                return undefined;
              }
              if (address !== subscriber.address) return undefined;
              yield* Effect.sleep("9 seconds");
              return yield* select(
                {
                  subscriber,
                  messages: [{ id: "mail", to: [address] }],
                  unread: ["mail"],
                  cursor: 1,
                },
                (prior) => ({ news: !prior, coverage: { cursor: 1, rung: ["mail"] } }),
                binding,
                () => true,
                null
              );
            }),
          Stream.never,
          { take: () => [], recentRecipients: undefined }
        );
        const next = pull({ method: "next", wait });
        const initial = yield* Effect.forkChild(next);
        yield* TestClock.adjust(first === "a slow peer" ? 8999 : 14999);
        expect(initial.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        expect(initial.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(initial)).toEqual({ status: expected });
        // No other peer may start with less than a full inspection left.
        expect(started).toEqual([peers[0]!.address]);
        const report = { visit: Bun.randomUUIDv7(), outcome: "covered" as const, posted: true };
        expect(yield* pull({ method: "next", wait: false, report })).toEqual({ status: "UNKNOWN" });
        expect(started).toHaveLength(1);

        // The unfinished tail gets the next slot. A sole timed-out inbox is still eligible.
        const resumed = yield* Effect.forkChild(next);
        yield* TestClock.adjust("9 seconds");
        expect(started).toEqual([peers[0]!.address, subscriber.address]);
        expect(resumed.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(resumed)).toMatchObject({
          status: "VISIT",
          action: "add",
          binding,
        });
      }).pipe(Effect.provide(TestClock.layer()))
    )
);

test("a station sweep retains a peer when roster discovery uses the whole start window", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const peer = stationPeer("a");
      const events: string[] = [];
      const pull = makeVisitPull(
        {
          localPeers: Effect.gen(function* () {
            events.push("roster");
            yield* Effect.sleep("5 seconds");
            return [peer];
          }),
        },
        (address) =>
          Effect.sync(() => {
            events.push(address);
            return undefined;
          }),
        Stream.never,
        { take: () => [], recentRecipients: undefined }
      );
      const next = yield* Effect.forkChild(pull({ method: "next", wait: true }));
      yield* TestClock.adjust("5 seconds");
      expect(next.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(next)).toEqual({ status: "UNKNOWN" });
      expect(events).toEqual(["roster"]);
      expect(yield* pull({ method: "next", wait: false })).toEqual({ status: "IDLE" });
      expect(events).toEqual(["roster", peer.address]);
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test("a station sweep retries an explicitly interrupted inspection before the remaining tail", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const started: string[] = [];
      const pull = makeVisitPull(
        { localPeers: Effect.succeed(["a", "b", "c"].map(stationPeer)) },
        (address) =>
          Effect.gen(function* () {
            started.push(address);
            if (address === "codex/b") yield* Effect.sleep("3 seconds");
            return undefined;
          }),
        Stream.never,
        { take: () => [], recentRecipients: undefined }
      );
      const interrupted = yield* Effect.forkChild(pull({ method: "next", wait: true }));
      yield* TestClock.adjust("1 second");
      expect(started).toEqual(["codex/a", "codex/b"]);
      yield* Fiber.interrupt(interrupted);
      expect(Exit.hasInterrupts(yield* Fiber.await(interrupted))).toBe(true);
      const resumed = yield* Effect.forkChild(pull({ method: "next", wait: false }));
      yield* TestClock.adjust("3 seconds");
      expect(started).toEqual(["codex/a", "codex/b", "codex/b", "codex/c"]);
      expect(resumed.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(resumed)).toEqual({ status: "IDLE" });
    }).pipe(Effect.provide(TestClock.layer()))
  ));

test.each(["borrow-failed", "resident"] as const)(
  "a station sweep after %s preserves the original reminder across an early recheck",
  (outcome) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const subscriber = stationPeer("a");
        const binding = wakeBinding(subscriber, { head: 2, incarnation: "ledger" });
        const pending = {
          subscriber,
          messages: [{ id: "mail", to: [subscriber.address] }],
          unread: ["mail"],
          cursor: 1,
        };
        let drained = false;
        const pull = makeVisitPull(
          { localPeers: Effect.succeed([subscriber]) },
          (_, select, options) => {
            if (options?.accepts?.(subscriber, binding) === false) return Effect.succeed(undefined);
            if (drained)
              return Effect.as(
                options?.idle?.(subscriber, binding, () => true, null) ?? Effect.void,
                undefined
              );
            return select(
              pending,
              (prior) => ({ news: !prior, coverage: { cursor: 1, rung: ["mail"] } }),
              binding,
              () => true,
              null
            );
          },
          Stream.never,
          { take: () => [], recentRecipients: undefined }
        );
        const next = pull({ method: "next", wait: false });
        const answer = (
          action: "add" | "recheck" | "remove",
          result: VisitReport["outcome"],
          posted: boolean
        ) =>
          Effect.gen(function* () {
            const visit = yield* next;
            expect(visit).toMatchObject({ status: "VISIT", action });
            if (visit.status !== "VISIT") return yield* Effect.die("Missing advisory visit");
            const report = { visit: visit.visit, outcome: result, posted };
            expect(yield* pull({ method: "next", wait: false, report })).toEqual({
              status: "IDLE",
            });
          });

        const failed = outcome === "borrow-failed";
        const retry = failed ? 30 : 6;
        // The failed borrow followed our own post. The resident's item was only observed.
        yield* answer("add", outcome, failed);
        yield* TestClock.adjust((retry - 1) * 1000);
        expect(yield* next).toEqual({ status: "IDLE" });
        yield* TestClock.adjust("1 second");
        yield* answer("recheck", failed ? "absent" : "resident", false);
        yield* TestClock.adjust((299 - retry) * 1000);
        expect(yield* next).toEqual({ status: "IDLE" });
        yield* TestClock.adjust("1 second");
        // Identical coverage. Only an exact local post can need cleanup.
        yield* answer("add", "covered", failed);
        drained = true;
        if (!failed) {
          expect(yield* next).toEqual({ status: "IDLE" });
          return;
        }
        // A busy helper preserved our receipt. The next pull cannot spin
        // offering the same cleanup, and admission spends the receipt once.
        yield* answer("remove", "deferred", true);
        expect(yield* next).toEqual({ status: "IDLE" });
        yield* TestClock.adjust("15 seconds");
        yield* answer("remove", "idle", false);
        expect(yield* next).toEqual({ status: "IDLE" });
      }).pipe(Effect.provide(TestClock.layer()))
    )
);

test(
  "a station sweep continues past a lost visit and a late report covers only observed mail",
  () =>
    withDispatch(async (remote) => {
      const probe = { ready: Deferred.makeUnsafe<void>() };
      await exercise({ ...remote, probe, dispatch: sweepProof(remote, probe) });
    }),
  30_000
);

for (const [name, proof] of [
  ...(process.platform === "darwin"
    ? [
        [
          "ordinary station driver isolates delivery, handback, replay and manual downgrade",
          stationDriverProof,
        ] as const,
      ]
    : []),
  [
    "original station clients recover committed publish and activity after authority replacement",
    stationWriteProof,
  ],
  [
    "original station clients recover lost acknowledgement and wait replies after authority replacement",
    stationMailboxProof,
  ],
  [
    "station participants recover targeted guidance and inspect uncertain membership across authority replacement",
    stationParticipantProof,
  ],
  [
    "station compact hook follows transferred holdings across authority replacement",
    stationCompactProof,
  ],
  [
    "station history bounds the combined reply and keeps the client usable",
    stationHistoryClientProof,
  ],
] as const) {
  test(name, async () => {
    const stationRoot = mkdtempSync("/tmp/bus-writes-");
    try {
      const peer = crypto.randomUUID();
      installStationIdentity(stationRoot);
      writeFileSync(join(stationRoot, `${peer}.key`), randomBytes(32).toString("hex"), {
        mode: 0o600,
      });
      const seed = await newWriter();
      const remote = { stationRoot, peer, writes: true };
      const open = (prepare?: StationFixture["prepare"], ordinary = false) =>
        Effect.gen(function* () {
          const writer = yield* Effect.promise(() =>
            fixture({ ...remote, prepare, ordinary }, seed)
          );
          yield* Effect.acquireRelease(
            Effect.promise(() => writer.start(writer.binding)),
            (started) => Effect.promise(() => started.stop())
          );
          const outcome = yield* Effect.promise(() => writer.done);
          if (Exit.isFailure(outcome)) throw Cause.squash(outcome.cause);
          expect(writer.proof.writers).toBe(1);
          return {
            binding: writer.binding,
            ledger: writer.stationLedger(),
            appends: writer.appends,
          };
        });
      const run: Effect.Effect<void, unknown, Scope.Scope> = proof(remote, open);
      await Effect.runPromise(run.pipe(Effect.scoped, Effect.timeout("20 seconds")));
    } finally {
      rmSync(stationRoot, { recursive: true, force: true });
    }
  }, 30_000);
}

test("an authenticated station recovers the committed read after losing its private MCP reply", async () => {
  const stationRoot = mkdtempSync("/tmp/bus-station-");
  try {
    const peer = crypto.randomUUID();
    const key = randomBytes(32).toString("hex");
    installStationIdentity(stationRoot);
    writeFileSync(join(stationRoot, `${peer}.key`), key, { mode: 0o600 });
    await exercise({ stationRoot, peer, key });
    // Start without the revoked key. The resident catalogue still works.
    await exercise({ stationRoot, peer });
    expect(existsSync(join(stationRoot, "bus.sock"))).toBe(false);
  } finally {
    rmSync(stationRoot, { recursive: true, force: true });
  }
}, 30_000);

for (const mode of ["desktop", "switch"] as const) {
  test(`Habitat defers ${mode} activation until authorized use`, async () => {
    const effects: string[] = [];
    const run = await fixture({ mode, effects, scenario: "failMount" });
    await expect(run.start(run.binding).then((started) => started.stop())).rejects.toThrow(
      "Controlled MCP mount failure"
    );
    expect(run.proof.writers).toBe(1);
    expect(run.events).toEqual(["acquired", "listening", "released"]);
    expect(effects).toEqual([]);
    await exercise({ mode, effects, scenario: "reconcile" });
  }, 30_000);
}

test("Habitat promotes only resident direct recipients for a remote publisher", async () => {
  await exercise({ mode: "desktop", effects: [], scenario: "remotePublisher" });
}, 30_000);

test("Habitat defers switch activation to an authorized status before reconciliation", async () => {
  await exercise({ mode: "switch", effects: [], scenario: "status" });
}, 30_000);

test("Habitat keeps a failed switch attachment closed across status and reconciliation", async () => {
  await exercise({ mode: "switch", effects: [], scenario: "failAttach" });
}, 30_000);

test("the paired listener closes before the shared writer store is released", async () => {
  const listenerRoot = mkdtempSync("/tmp/bus-listener-");
  try {
    writeFileSync(join(listenerRoot, "key"), randomBytes(32).toString("hex"), { mode: 0o600 });
    const run = await fixture({ listenerRoot });
    const started = await run.start(run.binding);
    const observe = (event: Deferred.Deferred<void>) =>
      Effect.runPromise(Deferred.await(event).pipe(Effect.timeout("4 seconds")));
    let stop: Promise<unknown> | undefined;
    let stopped = false;
    try {
      const outcome = await Effect.runPromise(
        Effect.promise(() => run.done).pipe(Effect.timeout("8 seconds"))
      );
      if (Exit.isFailure(outcome)) throw Cause.squash(outcome.cause);
      const request = Effect.runPromiseExit(run.request());
      await observe(run.waiting);
      stop = started.stop().finally(() => {
        stopped = true;
      });
      await observe(run.finalizing);
      expect(stopped).toBe(false);
      expect(run.events).not.toContain("released");
      Deferred.doneUnsafe(run.finish, Effect.void);
      await stop;
      const result = await request;
      expect(Exit.isFailure(result) && Cause.squash(result.cause)).toBeInstanceOf(LedgerError);
      expect(existsSync(join(listenerRoot, "scan.sock"))).toBe(false);
      expect(run.proof).toEqual({ writers: 1, reads: 1 });
      expect(run.appends()).toBe(0);
      expect(run.events.filter((event) => event !== "unsubscribed")).toEqual([
        "acquired",
        "entered",
        "scan-finalized",
        "released",
      ]);
      expect(run.events.filter((event) => event === "unsubscribed")).toHaveLength(1);
    } finally {
      Deferred.doneUnsafe(run.finish, Effect.void);
      await (stop ?? started.stop());
    }
  } finally {
    rmSync(listenerRoot, { recursive: true, force: true });
  }
}, 30_000);

test("Habitat wake observation reconfirms the owner's empty scan before reporting no mail", async () => {
  const { events } = await exercise("position");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat fences wake waits across replay and keeps observation separate from Claude wakes", async () => {
  const { events } = await exercise("observation");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat clients share Claude waits and wake again after a partial read", async () => {
  const { events } = await exercise("claude");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat requires the latest join for takeover and commits replay with the new owner", async () => {
  const { events } = await exercise("membership");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat preserves activity receipts and confirmed sends across reactivation", async () => {
  const { events } = await exercise("messaging");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat shares the designated bulletin across join, standalone orientation and retry", async () => {
  const { events } = await exercise("orientation");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat carries unread mail through a guarded takeover and serves the participant CLI", async () => {
  const { events } = await exercise("participant");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat shares ranked continuations and four query permits across HTTP and local callers", async () => {
  const { events } = await exercise(queryProof());
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

for (const scenario of ["retained-local", "retained-foreign", "retained-unknown"] as const) {
  test(`Habitat checks retained installation before local origin lookup (${scenario})`, async () => {
    const { events } = await exercise(scenario);
    expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
  }, 30_000);
}

test("Habitat isolates station observations and replay while sharing address permits", async () => {
  const { events } = await exercise("authority");
  expect(events.slice(3)).toEqual(["unsubscribed", "released"]);
}, 30_000);

test("Habitat shares one verified writer across owner reads and delivery", async () => {
  const { events, codex } = await exercise();
  expect(events.slice(3)).toEqual(["queue-closed", "unsubscribed", "released"]);
  expect(codex.adds()).toBe(1);
}, 30_000);

test("a wrong commit in the same ledger prevents both callers from starting", async () => {
  const { events, binding, config, start, proof } = await fixture();
  await insertRaw(config, { "@id": "https://example.org/fixture", "https://example.org/step": 2 });
  const wrong = {
    ...binding,
    anchor: { head: binding.anchor.head + 1, commit: binding.anchor.commit },
  };
  await expect(start(wrong).then((started) => started.stop())).rejects.toThrow(
    "Cannot verify the serving binding"
  );
  expect(proof.writers).toBe(0);
  expect(events).toEqual(["acquired", "released"]);
}, 30_000);

test("shutdown aborts the opening Fluree request and awaits the partial store's release", async () => {
  const { binding } = await fixture();
  const entered = Deferred.makeUnsafe<string>();
  const aborted = Deferred.makeUnsafe<void>();
  const response = Deferred.makeUnsafe<void>();
  const closing = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  let releases = 0;
  const client = HttpClient.make((request, url, signal) =>
    Effect.gen(function* () {
      signal.addEventListener("abort", () => Deferred.doneUnsafe(aborted, Effect.void));
      yield* Deferred.succeed(entered, url.pathname);
      yield* Deferred.await(response);
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
    })
  );
  const transport = Layer.effect(HttpClient.HttpClient)(
    Effect.acquireRelease(Effect.succeed(client), () =>
      Effect.gen(function* () {
        releases++;
        yield* Deferred.succeed(closing, undefined);
        yield* Deferred.await(resume);
      })
    )
  );
  const existing = openFluree(binding, { existingOnly: true }).pipe(Layer.provide(transport));
  const writer = Effect.runFork(
    runWriter(0, inactiveCodex, [binding, existing, verifyServeHistory(binding)])
  );
  const observe = <A>(signal: Deferred.Deferred<A>) =>
    Effect.runPromise(Deferred.await(signal).pipe(Effect.timeout("3 seconds")));
  try {
    expect(await observe(entered)).toContain("/show/");
    const stopping = Effect.runPromise(Fiber.interrupt(writer));
    await observe(aborted);
    await observe(closing);
    expect(writer.pollUnsafe()).toBeUndefined();
    Deferred.doneUnsafe(resume, Effect.void);
    await stopping;
    const exit = await Effect.runPromise(Fiber.await(writer));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(releases).toBe(1);
  } finally {
    Deferred.doneUnsafe(response, Effect.void);
    Deferred.doneUnsafe(resume, Effect.void);
    await Effect.runPromise(Fiber.interrupt(writer));
  }
}, 15_000);

test("writer shutdown waits for store release and distinguishes cleanup failure from interruption", async () => {
  for (const { opening, fail } of [
    { opening: true, fail: true },
    { opening: false, fail: false },
    { opening: false, fail: true },
  ]) {
    const { binding, instrumented, initial, events } = await fixture();
    const closing = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    const marker = "private store failure";
    const cleanup = Layer.effectDiscard(
      Effect.addFinalizer(() =>
        Deferred.succeed(closing, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.andThen(fail ? Effect.die(new Error(marker)) : Effect.void)
        )
      )
    );
    const program = runWriter(0, inactiveCodex, [
      binding,
      Layer.merge(instrumented, cleanup),
      opening
        ? Deferred.succeed(initial, undefined).pipe(Effect.andThen(Effect.never))
        : verifyServeHistory(binding),
    ]);
    const writer = Effect.runFork(program);
    const awaitSignal = (signal: Deferred.Deferred<void>) =>
      Effect.runPromise(Deferred.await(signal).pipe(Effect.timeout("5 seconds")));
    try {
      await awaitSignal(initial);
      const stopping = Effect.runPromise(Fiber.interrupt(writer));
      await awaitSignal(closing);
      expect(writer.pollUnsafe()).toBeUndefined();
      await Effect.runPromise(Deferred.succeed(resume, undefined));
      await stopping;
      const exit = await Effect.runPromise(Fiber.await(writer));
      if (Exit.isSuccess(exit)) throw new Error("Writer stopped before interruption");
      expect(events.filter((event) => event === "released")).toHaveLength(1);
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(!fail);
      if (fail) {
        const detail = Cause.pretty(exit.cause);
        expect(detail).toContain(
          opening ? "Writer startup or cleanup failed" : "Writer resource cleanup failed"
        );
        expect(detail).not.toContain(marker);
      }
    } finally {
      await Effect.runPromise(Deferred.succeed(resume, undefined));
      await Effect.runPromise(Fiber.interrupt(writer));
    }
  }
}, 30_000);
