import { expect } from "bun:test";
import { AckInput } from "@agent-bus/protocol/mailbox";
import type { DispatchKey, StationVisit, WakeBinding } from "@agent-bus/protocol/wake";
import type { Ledger } from "@agent-bus/store/contract";
import type { ServerLocalPluginContext } from "@habitat-ai/sdk/plugins/server/local";
import { Clock, Deferred, Duration, Effect, Fiber, Schema } from "effect";
import {
  dispatchAuthority,
  openDispatch,
  openOrdinaryDispatch,
} from "../apps/agent-bus/src/station-dispatch.ts";
import { dispatchExchange, type StationLink } from "../apps/agent-bus/src/station-transport.ts";
import type { busMcp } from "../plugins/server/mcp/bus/src/index.ts";
import type { ServeBinding } from "../resources/installation/contract.ts";
import {
  CodexError,
  type DaemonIssue,
  type OrdinaryStore,
  type Queue,
  type Queued,
  type SwitchStore,
} from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import { createClient } from "../services/station/src/client.ts";
import {
  type FixedRoute,
  makeDispatchExecutor,
} from "../services/station/src/service/modules/dispatch/model/policy";
import type { StationFixture } from "./habitat-station-support.ts";

function queueFixture(binding: WakeBinding, pause?: Deferred.Deferred<() => boolean>) {
  let occupied = false;
  let failWrite = false;
  let probe: (() => boolean) | undefined;
  let slot: string | undefined;
  let helper = false;
  let current = true;
  let writes = 0;
  let items: Queued[] = [];
  const spent = new Set<string>();
  let issued: readonly string[] = [];
  let captured = () => false;
  const journal = {
    dispatchAddresses: () => (slot ? [binding.address] : []),
    dispatch: () =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          if (occupied) return Effect.fail(denied);
          occupied = true;
          return Effect.succeed({
            read: () => slot,
            write: (value: string | undefined) => {
              if (failWrite) {
                failWrite = false;
                throw denied;
              }
              slot = value;
            },
          });
        }),
        () =>
          Effect.sync(() => {
            if (probe) expect(probe()).toBe(false);
            probe = undefined;
            occupied = false;
          })
      ),
    exclusive: Effect.suspend(() => (helper ? Effect.fail(denied) : Effect.succeed(3))),
  };
  const denied = new CodexError({ method: "fixture", message: "busy" });
  const queue: Queue = {
    add: () => Effect.die("unreserved add"),
    remove: () => Effect.die("unreserved remove"),
    rollout: () => Effect.die("unexpected borrow"),
    list: () => Effect.succeed(items),
  };
  const actions: Pick<NonNullable<Queue["fixed"]>, "add" | "remove"> = {
    add: (_, text, { clientUserMessageId, admit }, _deadline, marks) =>
      pause
        ? Effect.andThen(Deferred.succeed(pause, admit), Effect.never)
        : Effect.sync(() => {
            captured = admit;
            expect(admit()).toBe(true);
            expect(admit()).toBe(false);
            issued = marks;
            writes++;
            const item = { id: "queued", clientUserMessageId, text, plainText: true };
            items = [item];
            return item;
          }),
    remove: (_, id, admit) =>
      Effect.sync(() => {
        expect(items[0]?.id).toBe(id);
        expect(admit()).toBe(true);
        writes++;
        items = [];
        return true;
      }),
  };
  return {
    journal,
    queue,
    actions,
    covered: (marks: readonly string[]) =>
      marks.length > 0 && marks.every((mark) => spent.has(mark)),
    controls: {
      probeRelease: (admit: () => boolean) => {
        probe = admit;
      },
      failNextWrite: () => {
        failWrite = true;
      },
      current: () => current,
      writes: () => writes,
      consume: () => {
        expect(items.length).toBe(1);
        for (const mark of issued) spent.add(mark);
        items = [];
      },
      late: () => captured(),
      withdraw: () => {
        current = false;
      },
      block: (value: boolean) => {
        helper = value;
      },
      edit: (text = "changed") => {
        items = items.map((i) => ({ ...i, text }));
      },
    },
  };
}

export function fixedQueue(
  store: SwitchStore,
  route: Pick<FixedRoute, "instanceId" | "generationId" | "joinId" | "binding">,
  pause?: Deferred.Deferred<() => boolean>
) {
  const { binding } = route;
  const { journal, queue, actions, controls, covered } = queueFixture(binding, pause);
  const owner = { ...store, ...journal };
  const fixed = {
    ...route,
    threadId: binding.session,
    home: store.defaultHome,
    store: owner,
    native: {
      enrolled: true as const,
      admission: makeAdmission().admission,
      openQueue: Effect.succeed({
        ...queue,
        covered,
        fixed: {
          ...actions,
          boundTo: (candidate: SwitchStore, instance: string, home: string) =>
            candidate.shared === owner.shared &&
            instance === route.instanceId &&
            home === owner.defaultHome,
        },
      }),
    },
    current: controls.current,
    generation: "boot",
    nudge: "test nudge",
    nudgeHead: "test",
  };
  return { ...controls, fixed, start: () => makeDispatchExecutor(fixed) };
}

function ordinaryQueue(binding: WakeBinding) {
  const { journal, queue, actions, controls } = queueFixture(binding);
  const store: OrdinaryStore = {
    ...journal,
    installation: binding.installation,
    kind: "ordinary",
    defaultHome: "/fixture",
    identity: Bun.randomUUIDv7(),
    current: () => true,
    shared: () => {
      throw new Error("Unexpected helper");
    },
    verifyHelper: () => false,
  };
  const route = {
    kind: "ordinary" as const,
    store,
    binding,
    joinId: binding.run,
    threadId: binding.session,
    generation: "boot",
    native: {
      admission: makeAdmission().admission,
      openQueue: Effect.succeed({
        ...queue,
        ordinary: {
          ...actions,
          boundTo: (candidate: OrdinaryStore) => candidate === store,
        },
      }),
    },
    current: controls.current,
  };
  return { ...controls, route };
}

type DispatchRoute = Parameters<typeof createClient>[0]["route"];

type Bus = ServerLocalPluginContext<typeof busMcp.services>["clients"]["bus"];

// The queue and helper witness outlive the two separate Habitat writer boots.
export function dispatchProof(remote: StationFixture, store: SwitchStore) {
  const fixed = routeProof(remote, "fixed", (binding) => {
    const f = fixedQueue(store, {
      instanceId: "main",
      generationId: "g1",
      joinId: binding.run,
      binding,
    });
    return { ...f, route: f.fixed };
  });
  const ordinary = routeProof(remote, "ordinary", ordinaryQueue);
  return (...args: Parameters<typeof fixed>) => Effect.andThen(fixed(...args), ordinary(...args));
}

function routeProof(
  remote: StationFixture,
  name: string,
  make: (
    binding: WakeBinding
  ) => ReturnType<typeof queueFixture>["controls"] & { route: DispatchRoute }
) {
  const local = { address: `codex/dispatch-${name}`, session: Bun.randomUUIDv7() };
  const sender = { address: `fixture/source-${name}`, session: `station-source-${name}` };
  const sibling = { address: `fixture/dispatch-peer-${name}`, session: `station-peer-${name}` };
  const manual = { runtime: "other" as const, cwd: "/test" };
  const read = { ...local, readId: Bun.randomUUIDv7() };
  let state: { fixture: ReturnType<typeof make>; first: string; later: string } | undefined;
  return (bus: Bus, ledger: Ledger["Service"], binding: ServeBinding) =>
    Effect.gen(function* () {
      const owner = bus.withInvocation({
        invocation: { actor: "interactive", installation: remote.peer },
      });
      const resident = bus.withInvocation({ invocation: { actor: "interactive" } });
      const link: StationLink = {
        root: remote.stationRoot,
        target: { ...binding, station: remote.peer, authority: binding.installation },
      };
      const open = (route: DispatchRoute) => openDispatch(link, route);
      const send = (body: string, to = local.address) =>
        Effect.gen(function* () {
          const result = yield* resident.messaging.publish({
            from: sender.address,
            session: sender.session,
            to: [to],
            body,
          });
          if (!result.id) throw new Error("Missing publish id");
          return result.id;
        });
      const slot = () =>
        Effect.gen(function* () {
          if (!ledger.dispatchAt) throw new Error("Dispatch store unavailable");
          return yield* ledger.dispatchAt(local.address, (yield* ledger.presenceAt()).cut);
        });
      if (!state) {
        yield* owner.membership.join({
          ...local,
          runtime: "codex",
          codexThreadId: local.session,
          topics: ["ambient"],
          cwd: "/test",
        });
        yield* owner.membership.join({ ...sibling, ...manual });
        yield* resident.membership.join({ ...sender, ...manual });
        const first = yield* send("receipt");
        const served = yield* owner.mailbox.read(read);
        expect(served.messages.map((m) => m.id)).toEqual([first]);
        expect(served.receipt?.replayed).toBe(false);
        const later = yield* send("eligible");
        const join = (yield* ledger.presenceAt()).entries.find((e) => e.from === local.address);
        if (!join) throw new Error("Missing dispatch enrollment");
        const wake: WakeBinding = {
          ...local,
          runtime: "codex",
          installation: remote.peer,
          incarnation: binding.incarnation,
          run: join.id,
        };
        const fixture = make(wake);
        const { route } = fixture;
        if (route.kind === "ordinary") {
          const before = yield* ledger.end;
          // A live connection alone cannot authorize a different store, and
          // an unavailable provider has no admission lifetime to bind.
          for (const change of [
            { store: { ...route.store } },
            { native: { openQueue: route.native.openQueue } },
          ]) {
            const denied = openDispatch(link, { ...route, ...change });
            expect(yield* Effect.promise(() => denied())).toEqual({ status: "unresolved" });
            expect(fixture.writes()).toBe(0);
            expect(yield* ledger.end).toBe(before);
          }
        }
        const run = open(route);
        fixture.block(true);
        expect(yield* Effect.promise((signal) => run(undefined, { signal }))).toEqual({
          status: "unresolved",
        });
        expect(fixture.writes()).toBe(1);
        expect(yield* slot()).toMatchObject({
          status: "OPEN",
          key: { binding: wake, action: "add" },
        });
        state = { fixture, first, later };
        return;
      }

      const { fixture, first, later } = state;
      const guard = yield* slot();
      if (guard.status !== "OPEN") throw new Error("Lost the dispatch guard across restart");
      const held = yield* ledger.end;
      // A replay never attempts an ACK. Its refusal proves the read gate itself.
      expect(yield* Effect.flip(owner.mailbox.read(read))).toMatchObject({
        code: "LEDGER_ERROR",
        message: expect.stringContaining("station action"),
      });
      expect(yield* Effect.flip(owner.mailbox.read({ ...local, peek: true }))).toMatchObject({
        code: "LEDGER_ERROR",
      });
      expect(yield* ledger.end).toBe(held);
      expect((yield* owner.mailbox.read({ ...sibling, peek: true })).messages).toEqual([]);
      const arrival = yield* send("late");
      const exchange = dispatchExchange(link);
      const authority = dispatchAuthority(exchange);
      expect(yield* authority.decide(guard.key)).toEqual({ status: "REFUSED" });
      expect(
        yield* authority.retire({
          key: { ...guard.key, operation: Bun.randomUUIDv7() },
          outcome: "unused",
        })
      ).toEqual({ status: "REFUSED" });
      expect(yield* slot()).toEqual(guard);
      // The assignment was withdrawn and the old station can no longer run.
      // Recovery has the journal and a retirement port, never a queue or a route.
      fixture.withdraw();
      const action = { address: local.address, operation: guard.key.operation };
      const recover = (retire: typeof authority.retire) =>
        createClient({ store: fixture.route.store, authority: { retire } }).dispatch;
      const client = recover(authority.retire);
      const inventory = { status: "ok" as const, actions: [action] };
      expect(yield* Effect.promise(() => client.outstanding())).toEqual(inventory);
      const unresolved = { status: "unresolved" } as const;
      const attemptRetirement = (request = action) =>
        Effect.promise((signal) => client.retire(request, { signal }));
      expect(yield* attemptRetirement()).toEqual(unresolved);
      expect(yield* slot()).toEqual(guard);
      fixture.block(false);
      if (fixture.route.kind === "ordinary") {
        for (const change of [{ identity: Bun.randomUUIDv7() }, { defaultHome: "/other" }]) {
          const wrong = createClient({
            store: { ...fixture.route.store, ...change },
            authority: { retire: authority.retire },
          }).dispatch;
          expect(yield* Effect.promise(() => wrong.retire(action))).toEqual(unresolved);
          expect(yield* slot()).toEqual(guard);
        }
      }
      expect(yield* attemptRetirement({ ...action, operation: Bun.randomUUIDv7() })).toEqual(
        unresolved
      );
      expect(yield* slot()).toEqual(guard);
      let calls = 0;
      const dropping = dispatchAuthority(async (request) => {
        calls++;
        const result = await exchange(request);
        await result.body?.cancel();
        throw new Error("Lost retirement reply");
      });
      const interrupted = recover(dropping.retire);
      expect(yield* Effect.promise((signal) => interrupted.retire(action, { signal }))).toEqual(
        unresolved
      );
      expect(calls).toBe(1);
      expect(yield* Effect.promise(() => client.outstanding())).toEqual(inventory);
      const retired = yield* slot();
      expect(retired).toMatchObject({ status: "CLOSED", revision: expect.any(String) });
      const closed = yield* ledger.end;
      expect(yield* attemptRetirement()).toEqual({ status: "retired", outcome: "unknown" });
      expect(yield* Effect.promise(() => client.outstanding())).toEqual({
        status: "ok",
        actions: [],
      });
      expect(yield* attemptRetirement()).toEqual(unresolved);
      expect(fixture.writes()).toBe(1);
      expect(fixture.late()).toBe(false);
      expect(yield* slot()).toEqual(retired);
      const replay = yield* owner.mailbox.read(read);
      expect(replay.receipt?.replayed).toBe(true);
      expect(replay.messages.map((m) => m.id)).toEqual([first]);
      expect(
        (yield* owner.mailbox.read({ ...local, peek: true })).messages.map((m) => m.id)
      ).toEqual([later, arrival]);
      expect(yield* ledger.end).toBe(closed);

      // Only a separately selected fresh executor can resume work.
      const route = { ...fixture.route, current: () => true };
      const run = open(route);
      const attempt = () => Effect.promise((signal) => run(undefined, { signal }));
      const confirmed = { status: "retired", outcome: "confirmed" } as const;
      const waiting = [later, arrival];
      if (route.kind === "ordinary") {
        // The visible nudge prevents a duplicate. Retirement alone never
        // gives the replacement permission to delete it, even after a read.
        expect(yield* attempt()).toEqual(unresolved);
        expect(yield* ledger.end).toBe(closed);
        const received = yield* owner.mailbox.read(local);
        expect(received.messages.map((m) => m.id)).toEqual(waiting);
        expect(yield* attempt()).toEqual({ status: "idle" });
        expect(fixture.writes()).toBe(1);
        fixture.consume();
      } else {
        // Only Desktop has positive coverage of consumed queue inputs.
        // The late arrival was never covered by the original add.
        fixture.consume();
        expect(yield* attempt()).toEqual(confirmed);
        fixture.consume();
        const spent = yield* ledger.end;
        expect(spent).toBe(closed + 2);
        expect(yield* attempt()).toEqual({ status: "idle" });
        expect(yield* attempt()).toEqual({ status: "idle" });
        expect(yield* ledger.end).toBe(spent);
        expect(fixture.writes()).toBe(2);
      }

      const writes = fixture.writes();
      const fresh = yield* send("different");
      expect(yield* attempt()).toEqual(confirmed);
      expect(fixture.writes()).toBe(writes + 1);
      const final = yield* owner.mailbox.read({ ...local, readId: replay.nextReadId });
      expect(final.messages.map((m) => m.id)).toEqual(
        route.kind === "ordinary" ? [fresh] : [...waiting, fresh]
      );
      expect(yield* attempt()).toEqual(confirmed);
      expect(fixture.writes()).toBe(writes + 2);
      const empty = yield* ledger.end;
      expect(yield* attempt()).toEqual({ status: "idle" });
      expect(yield* ledger.end).toBe(empty);

      if (route.kind === "ordinary") {
        yield* borrowGrants(owner, ledger, link, guard.key, send);
        const eligible = yield* send("daemon issue");
        fixture.block(true); // An unrelated queue helper still holds the shared lock.
        yield* issueProof(route, fixture, link, ledger);
        expect((yield* owner.mailbox.read(local)).messages.map((m) => m.id)).toEqual([eligible]);
      }
    });
}

// A borrow can wake the reader. Its ACK must not retire the grant or permit another action.
function borrowGrants<E>(
  owner: ReturnType<Bus["withInvocation"]>,
  ledger: Ledger["Service"],
  link: StationLink,
  original: DispatchKey,
  send: (body: string, to?: string) => Effect.Effect<string, E>
) {
  return Effect.gen(function* () {
    const { address, session } = original.binding;
    const holder = { address, session };
    const exchange = dispatchExchange(link);
    const authority = dispatchAuthority(exchange);
    const inspect = ledger.dispatchAt;
    if (!inspect) return yield* Effect.die("Missing dispatch store");
    const slot = ledger.presenceAt().pipe(Effect.flatMap(({ cut }) => inspect(address, cut)));
    let previous: DispatchKey | undefined;
    for (const action of ["resume", "start"] as const) {
      const closed = yield* slot;
      if (closed.status !== "CLOSED" || !closed.revision)
        return yield* Effect.die("Missing predecessor");
      const key = { ...original, action, operation: Bun.randomUUIDv7(), prior: closed.revision };
      const refused = { status: "REFUSED" } as const;
      expect(yield* authority.decide(key)).toEqual(refused);
      yield* owner.messaging.activity({
        ...holder,
        activity: "inactive",
        operation: Bun.randomUUIDv7(),
      });
      const quiet = yield* send("suppressed", "#ambient");
      expect(yield* authority.decide(key)).toEqual(refused);
      const direct = yield* send("eligible");
      if (previous) expect(yield* authority.decide(previous)).toEqual(refused);
      expect(yield* authority.decide({ ...key, joinId: Bun.randomUUIDv7() })).toEqual(refused);
      const before = yield* ledger.end;
      if (action === "resume") {
        const dropped: unknown[] = [];
        const lost = dispatchAuthority(async (request) => {
          dropped.push(await (await exchange(request)).json());
          throw new Error("Lost grant reply");
        });
        expect(yield* lost.decide(key)).toEqual({ status: "UNKNOWN" });
        expect(dropped).toMatchObject([{ status: "GRANTED", key }]);
      } else expect(yield* authority.decide(key)).toMatchObject({ status: "GRANTED", key });
      expect(yield* slot).toEqual({ status: "OPEN", key });
      expect(yield* authority.decide(key)).toEqual(refused);
      expect(yield* authority.observe(key.binding, key.joinId)).toEqual({ status: "BLOCKED" });
      expect(
        yield* authority.decide({ ...key, action: "add", operation: Bun.randomUUIDv7() })
      ).toEqual(refused);

      const peek = yield* owner.mailbox.read({ ...holder, peek: true });
      expect(peek.messages.map((m) => m.id)).toEqual([quiet, direct]);
      const ack = yield* Schema.decodeUnknownEffect(AckInput)({ ...holder, receipt: peek.receipt });
      expect((yield* owner.mailbox.ack(ack)).receipt.replayed).toBe(false);
      const replay = yield* owner.mailbox.read({ ...holder, readId: ack.receipt.readId });
      expect(replay.receipt?.replayed).toBe(true);
      expect(replay.messages).toEqual(peek.messages);
      expect(yield* ledger.end).toBe(before + 2);
      expect(yield* slot).toEqual({ status: "OPEN", key });
      const retire = authority.retire({ key, outcome: "unknown" });
      expect(yield* retire).toEqual({ status: "CLOSED" });
      expect(yield* retire).toEqual({ status: "CLOSED" });
      expect(yield* ledger.end).toBe(before + 3);
      previous = key;
    }
  });
}

export interface SweepProbe {
  last?: string;
  readonly ready: Deferred.Deferred<void>;
}

/** The station asks for useful work, never for an authority roster or a grant. */
export function sweepProof(remote: StationFixture, probe: SweepProbe) {
  return (bus: Bus, ledger: Ledger["Service"], binding: ServeBinding) =>
    Effect.gen(function* () {
      const station = bus.withInvocation({
        invocation: { actor: "interactive", installation: remote.peer },
      });
      const resident = bus.withInvocation({ invocation: { actor: "interactive" } });
      const publisher = { from: "fixture/source", session: "source" };
      yield* resident.membership.join({
        address: publisher.from,
        session: publisher.session,
        runtime: "other",
        cwd: "/test",
      });
      const send = (to: string[], body: string) =>
        resident.messaging.publish({ ...publisher, to, body });
      const join = (address: string, topics: string[] = []) =>
        Effect.gen(function* () {
          const session = Bun.randomUUIDv7();
          yield* station.membership.join({
            address,
            session,
            topics,
            runtime: "codex",
            codexThreadId: session,
            cwd: "/test",
          });
          return { address, session };
        });
      const early = yield* join("codex/early");
      const sibling = yield* join("codex/sibling");
      const quiet = yield* join("codex/quiet", ["quiet"]);
      const hinted = yield* join("codex/hinted");
      yield* station.messaging.activity({
        ...quiet,
        activity: "inactive",
        operation: Bun.randomUUIDv7(),
      });
      yield* send(["#quiet"], "suppressed");

      const exchange = dispatchExchange({
        root: remote.stationRoot,
        target: { ...binding, station: remote.peer, authority: binding.installation },
      });
      let calls = 0;
      let lose = false;
      let dropped: unknown;
      const authority = dispatchAuthority(async (request) => {
        calls++;
        const response = await exchange(request);
        if (!lose) return response;
        dropped = await response.json();
        throw new Error("Lost advisory reply");
      });
      const next = (completed?: StationVisit) =>
        authority.next({
          method: "next",
          wait: false,
          ...(completed && {
            report: { visit: completed.visit, outcome: "covered", posted: false },
          }),
        });
      const visit = (address: string, completed?: StationVisit) =>
        Effect.gen(function* () {
          const result = yield* next(completed);
          expect(result).toMatchObject({
            status: "VISIT",
            binding: { address, installation: remote.peer },
            action: "add",
          });
          if (result.status !== "VISIT") return yield* Effect.die("Missing advisory visit");
          return result;
        });

      expect(yield* next()).toEqual({ status: "IDLE" });
      expect(calls).toBe(1);
      const first = yield* send([early.address, sibling.address], "shared");
      if (!first.id) return yield* Effect.die("Missing sweep mail");
      const before = yield* ledger.end;
      lose = true;
      expect(yield* next()).toEqual({ status: "UNKNOWN" });
      lose = false;
      expect(calls).toBe(2);
      expect(dropped).toMatchObject({ status: "VISIT", binding: early, action: "add" });
      // No completion report has been sent. The owner can already use its address.
      const peek = yield* station.mailbox.read({ ...early, peek: true });
      expect(peek.messages.map((m) => m.id)).toEqual([first.id]);
      expect(yield* ledger.end).toBe(before);

      // A direct promotion must not consume the next ordinary slot or erase the
      // promoted peer's later slot. No owner read is needed to unblock the sweep.
      yield* send([hinted.address], "early promotion");
      const promoted = yield* visit(hinted.address);
      expect(promoted.marks).toHaveLength(1);
      yield* send([hinted.address], "after the visit");
      const ordinary = yield* visit(sibling.address, promoted);
      // A delayed duplicate cannot spend the sibling's offer or take the next slot.
      expect(yield* next(promoted)).toEqual({ status: "UNKNOWN" });
      const later = yield* visit(hinted.address, ordinary);
      expect(later.visit).not.toBe(promoted.visit);
      expect(later.marks).toHaveLength(2);
      expect(yield* ledger.end).toBe(before + 2);
      const batch = yield* station.mailbox.read(early);
      expect(batch.messages).toEqual(peek.messages);
      expect(batch.receipt?.replayed).toBe(false);
      // The owner advanced while the two-message report was in flight.
      const partial = yield* station.mailbox.read({ ...hinted, limit: 1 });
      expect(partial.messages.map((m) => m.body)).toEqual(["early promotion"]);
      expect(yield* next(later)).toEqual({ status: "IDLE" });
      const rest = yield* visit(hinted.address);
      expect(rest.marks).toHaveLength(1);
      expect(yield* next(rest)).toEqual({ status: "IDLE" });
      // A complete fresh pass skips covered and suppressed inboxes in one round trip.
      const end = calls;
      expect(yield* next()).toEqual({ status: "IDLE" });
      expect(calls).toBe(end + 1);
      const unread = yield* station.mailbox.read({ ...quiet, peek: true });
      expect(unread.messages.map((m) => m.body)).toEqual(["suppressed"]);
      expect(yield* ledger.end).toBe(before + 4);

      // The first inbox has already been inspected. Neither a direct hint nor
      // the 15-second poll can satisfy this waiting request.
      probe.last = hinted.address;
      const pending = yield* authority.next({ method: "next", wait: true }).pipe(Effect.forkChild);
      yield* Deferred.await(probe.ready);
      const during = yield* station.mailbox.read({ ...hinted, peek: true });
      expect(during.messages.map((m) => m.body)).toEqual(["after the visit"]);
      expect(pending.pollUnsafe()).toBeUndefined();
      yield* send([early.address, publisher.from], "after discovery");
      expect(yield* Fiber.join(pending).pipe(Effect.timeout("4 seconds"))).toMatchObject({
        status: "VISIT",
        binding: early,
        action: "add",
      });
      expect(calls).toBe(end + 2);
      expect(yield* ledger.end).toBe(before + 5);
    });
}

// Keep the actual authority and address claim. The provider tests exercise
// the synchronous send, late reply and local handback around this boundary.
function issueProof(
  route: Extract<DispatchRoute, { kind: "ordinary" }>,
  fixture: ReturnType<typeof queueFixture>["controls"],
  link: StationLink,
  ledger: Ledger["Service"]
) {
  return Effect.gen(function* () {
    const {
      store,
      threadId,
      binding: { address },
    } = route;
    const { issue, dispatch } = openOrdinaryDispatch(link, route);
    const exchange = dispatchExchange(link);
    const authority = dispatchAuthority(exchange);
    const recover = (journal = store) =>
      createClient({ store: journal, authority: { retire: authority.retire } }).dispatch;
    const recovery = recover();
    const inspect = ledger.dispatchAt;
    if (!inspect) throw new Error("Missing dispatch store");
    const slot = ledger.presenceAt().pipe(Effect.flatMap(({ cut }) => inspect(address, cut)));
    const deadline =
      (yield* Clock.Clock).monotonicTimeNanosUnsafe() +
      Duration.toNanosUnsafe(Duration.seconds(45));
    const denied = (work: ReturnType<DaemonIssue>) =>
      work.pipe(
        Effect.scoped,
        Effect.result,
        Effect.map((result) => result._tag === "Failure")
      );
    const before = yield* ledger.end;
    expect(yield* denied(issue("resume", deadline, { ...store }, threadId))).toBe(true);
    expect(yield* denied(issue("resume", deadline, store, Bun.randomUUIDv7()))).toBe(true);
    expect(yield* denied(issue("start", 0n, store, threadId))).toBe(true);
    expect(yield* ledger.end).toBe(before);

    // Interrupt before issue. Retiring or replacing this still-live grant
    // must fail even when the operator presents its exact operation.
    const paused = yield* Deferred.make<() => boolean, CodexError>();
    const worker = yield* issue("resume", deadline, store, threadId).pipe(
      Deferred.into(paused),
      Effect.andThen(Effect.never),
      Effect.scoped,
      Effect.forkChild
    );
    const escaped = yield* Deferred.await(paused);
    const held = yield* slot;
    if (held.status !== "OPEN") throw new Error("Missing live resume");
    fixture.probeRelease(escaped);
    const unresolved = { status: "unresolved" } as const;
    expect(
      yield* Effect.promise(() => recovery.retire({ address, operation: held.key.operation }))
    ).toEqual(unresolved);
    expect(yield* Effect.promise(() => dispatch())).toEqual(unresolved);
    expect(yield* slot).toEqual(held);
    yield* Fiber.interrupt(worker);
    expect(escaped()).toBe(false);
    expect(yield* slot).toMatchObject({ status: "CLOSED" });

    const lost = dispatchAuthority(async (request) => {
      const result = await exchange(request);
      await result.body?.cancel();
      throw new Error("Lost issue response");
    });
    const bind = (port: typeof authority) => {
      let callback: DaemonIssue | undefined;
      createClient({
        route,
        authority: port,
        attachIssue: (issue) => {
          callback = issue;
        },
      });
      if (!callback) throw new Error("Missing issue callback");
      return callback;
    };
    const withdrawn: DispatchKey[] = [];
    const lostGrant = bind({
      ...authority,
      decide: lost.decide,
      retire: (terminal) => {
        expect(terminal.outcome).toBe("unused");
        withdrawn.push(terminal.key);
        return authority.retire(terminal);
      },
    });
    const start = yield* ledger.end;
    expect(yield* denied(lostGrant("resume", deadline, store, threadId))).toBe(true);
    expect(yield* ledger.end).toBe(start + 2);
    expect(yield* slot).toMatchObject({ status: "CLOSED" });
    expect(withdrawn).toHaveLength(1);
    const operations = new Set([held.key.operation, ...withdrawn.map((key) => key.operation)]);
    expect(operations.size).toBe(2);

    let sends = 0;
    const lostRetirement = bind({ ...authority, retire: lost.retire });
    for (const action of ["start", "resume"] as const) {
      const acquire = action === "start" ? lostRetirement : issue;
      const predecessor = yield* slot;
      if (predecessor.status !== "CLOSED") throw new Error("Missing prior retirement");
      const key = yield* Effect.scoped(
        Effect.gen(function* () {
          const admit = yield* acquire(action, deadline, store, threadId);
          const opened = yield* slot;
          if (opened.status !== "OPEN") throw new Error("Missing live grant");
          expect(opened.key.action).toBe(action);
          expect(opened.key.prior).toBe(predecessor.revision);
          expect(operations.has(opened.key.operation)).toBe(false);
          operations.add(opened.key.operation);
          if (admit()) sends++;
          expect(admit()).toBe(false);
          if (action === "resume") fixture.failNextWrite();
          return opened.key;
        })
      );
      // Lost retirement leaves a terminal row. Failed terminal persistence
      // leaves pending intent. Neither can be used for another native send.
      const saved = yield* slot;
      expect(saved.status).toBe(action === "start" ? "CLOSED" : "OPEN");
      const request = { address, operation: key.operation };
      expect(yield* denied(issue(action, deadline, store, threadId))).toBe(true);
      expect(yield* Effect.promise(() => recovery.outstanding())).toEqual({
        status: "ok",
        actions: [request],
      });
      const wrong = recover({ ...store, identity: Bun.randomUUIDv7() });
      expect(yield* Effect.promise(() => wrong.retire(request))).toEqual(unresolved);
      expect(
        yield* Effect.promise(() => recovery.retire({ ...request, operation: Bun.randomUUIDv7() }))
      ).toEqual(unresolved);
      expect(yield* slot).toEqual(saved);
      const prior = yield* ledger.end;
      expect(yield* Effect.promise(() => recovery.retire(request))).toEqual({
        status: "retired",
        outcome: "unknown",
      });
      expect(yield* ledger.end).toBe(prior + (saved.status === "OPEN" ? 1 : 0));
      expect(yield* slot).toMatchObject({ status: "CLOSED" });
      expect(yield* Effect.promise(() => recovery.outstanding())).toEqual({
        status: "ok",
        actions: [],
      });
      expect(sends).toBe(action === "start" ? 1 : 2);
    }
  });
}
