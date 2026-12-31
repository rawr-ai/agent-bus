import { expect } from "bun:test";
import type { WakeBinding } from "@agent-bus/protocol/wake";
import type { Ledger } from "@agent-bus/store/contract";
import type { ServerLocalPluginContext } from "@habitat-ai/sdk/plugins/server/local";
import { Deferred, Effect } from "effect";
import { dispatchAuthority, openFixedDispatch } from "../apps/agent-bus/src/station-dispatch.ts";
import { dispatchExchange, type StationLink } from "../apps/agent-bus/src/station-transport.ts";
import type { busMcp } from "../plugins/server/mcp/bus/src/index.ts";
import type { ServeBinding } from "../resources/installation/contract.ts";
import {
  CodexError,
  type Queue,
  type Queued,
  type SwitchStore,
} from "../resources/native/contract.ts";
import { makeAdmission } from "../resources/native/providers/codex/admission.ts";
import { createClient } from "../services/station/src/client.ts";
import {
  type FixedRoute,
  makeFixedExecutor,
} from "../services/station/src/service/modules/dispatch/model/policy";
import type { StationFixture } from "./habitat-station-support.ts";

export function fixedQueue(
  store: SwitchStore,
  route: Pick<FixedRoute, "instanceId" | "generationId" | "joinId" | "binding">,
  pause?: Deferred.Deferred<() => boolean>
) {
  const { binding } = route;
  let occupied = false;
  let slot: string | undefined;
  let helper = false;
  let current = true;
  let writes = 0;
  let items: Queued[] = [];
  const spent = new Set<string>();
  let issued: readonly string[] = [];
  let captured = () => false;
  const owner = {
    ...store,
    dispatchAddresses: () => (slot ? [binding.address] : []),
    dispatch: () =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          if (occupied) return Effect.fail(denied);
          occupied = true;
          return Effect.succeed({
            read: () => slot,
            write: (value: string | undefined) => {
              slot = value;
            },
          });
        }),
        () =>
          Effect.sync(() => {
            occupied = false;
          })
      ),
    exclusive: Effect.suspend(() => (helper ? Effect.fail(denied) : Effect.succeed(3))),
  } satisfies SwitchStore;
  const denied = new CodexError({ method: "fixture", message: "busy" });
  const queue: Queue = {
    add: () => Effect.die("unreserved add"),
    remove: () => Effect.die("unreserved remove"),
    rollout: () => Effect.die("unexpected borrow"),
    list: () => Effect.succeed(items),
    covered: (marks) => marks.length > 0 && marks.every((mark) => spent.has(mark)),
    fixed: {
      boundTo: (store, instance, home) =>
        store.shared === owner.shared &&
        instance === route.instanceId &&
        home === store.defaultHome,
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
    },
  };
  const fixed = {
    ...route,
    binding,
    threadId: binding.session,
    home: store.defaultHome,
    store: owner,
    native: {
      enrolled: true as const,
      admission: makeAdmission().admission,
      openQueue: Effect.succeed(queue),
    },
    current: () => current,
    generation: "boot",
    nudge: "test nudge",
    nudgeHead: "test",
  };
  return {
    fixed,
    start: () => makeFixedExecutor(fixed),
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
  };
}
type Bus = ServerLocalPluginContext<typeof busMcp.services>["clients"]["bus"];

// The queue and helper witness outlive the two separate Habitat writer boots.
export function dispatchProof(remote: StationFixture, store: SwitchStore) {
  const local = { address: "codex/dispatch", session: Bun.randomUUIDv7() };
  const sender = { address: "fixture/source", session: "station-source" };
  const sibling = { address: "fixture/dispatch-peer", session: "station-peer" };
  const manual = { runtime: "other" as const, cwd: "/test" };
  const read = { ...local, readId: Bun.randomUUIDv7() };
  let state: { fixture: ReturnType<typeof fixedQueue>; first: string; later: string } | undefined;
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
      const send = (body: string) =>
        Effect.gen(function* () {
          const result = yield* resident.messaging.publish({
            from: sender.address,
            session: sender.session,
            to: [local.address],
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
        const fixture = fixedQueue(store, {
          instanceId: "main",
          generationId: "g1",
          joinId: wake.run,
          binding: wake,
        });
        const run = openFixedDispatch(link, fixture.fixed);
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
        createClient({ store: fixture.fixed.store, authority: { retire } }).dispatch;
      const client = recover(authority.retire);
      const inventory = { status: "ok" as const, actions: [action] };
      expect(yield* Effect.promise(() => client.outstanding())).toEqual(inventory);
      const unresolved = { status: "unresolved" } as const;
      const attemptRetirement = (request = action) =>
        Effect.promise((signal) => client.retire(request, { signal }));
      expect(yield* attemptRetirement()).toEqual(unresolved);
      expect(yield* slot()).toEqual(guard);
      fixture.block(false);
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

      // The late arrival was never covered. After positive native consumption
      // of both inputs, the unread batch alone must cause no more writes.
      // Only a separately selected fresh executor can resume ordinary work.
      const run = openFixedDispatch(link, { ...fixture.fixed, current: () => true });
      const attempt = () => Effect.promise((signal) => run(undefined, { signal }));
      const confirmed = { status: "retired", outcome: "confirmed" } as const;
      fixture.consume();
      expect(yield* attempt()).toEqual(confirmed);
      fixture.consume();
      const spent = yield* ledger.end;
      expect(spent).toBe(closed + 2);
      expect(yield* attempt()).toEqual({ status: "idle" });
      expect(yield* attempt()).toEqual({ status: "idle" });
      expect(yield* ledger.end).toBe(spent);
      expect(fixture.writes()).toBe(2);

      const fresh = yield* send("different");
      expect(yield* attempt()).toEqual(confirmed);
      expect(fixture.writes()).toBe(3);
      const final = yield* owner.mailbox.read({ ...local, readId: replay.nextReadId });
      expect(final.messages.map((m) => m.id)).toEqual([later, arrival, fresh]);
      expect(yield* attempt()).toEqual(confirmed);
      expect(fixture.writes()).toBe(4);
      const empty = yield* ledger.end;
      expect(yield* attempt()).toEqual({ status: "idle" });
      expect(yield* ledger.end).toBe(empty);
    });
}
