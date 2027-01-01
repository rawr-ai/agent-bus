import {
  type CodexConnections,
  CodexRouteCurrent,
  type DaemonIssue,
  type DesktopQueue,
  type OrdinaryStore,
  type Queued,
  type SwitchStore,
  timeLimit,
} from "@agent-bus/native/contract";
import { DesktopId } from "@agent-bus/protocol/switch";
import {
  DispatchDecision,
  type DispatchKey,
  type DispatchObservation,
  fitsDispatchReturn,
  isIssueAction,
  sameDispatchKey,
  type WakeBinding,
} from "@agent-bus/protocol/wake";
import { Clock, Duration, Effect, Schema } from "effect";

import type { DispatchAuthority } from "../../../../model/ports/index.js";
import {
  checked,
  type Destination,
  destinations,
  digest,
  invalid,
  issueRecord,
  issueTarget,
  journal,
  type RecordOfAction,
  record,
  sameDestination,
  target,
} from "./journal.ts";

export interface FixedRoute extends Route {
  readonly kind?: "fixed";
  readonly store: SwitchStore;
  readonly native: DesktopQueue;
  readonly instanceId: string;
  readonly home: string;
  readonly generationId: string;
}

export interface OrdinaryRoute extends Route {
  readonly kind: "ordinary";
  readonly store: OrdinaryStore;
  readonly native: Pick<CodexConnections, "admission" | "openQueue">;
}

interface Route {
  readonly binding: WakeBinding;
  readonly joinId: string;
  readonly threadId: string;
  readonly current: () => boolean;
  readonly generation: string;
  readonly nudge: string;
  readonly nudgeHead: string;
}

const decision = Schema.decodeUnknownSync(DispatchDecision, { onExcessProperty: "error" });
const timeout = Duration.seconds(6);

/** Bind a locally selected original once. The service supplies no native input or item IDs. */
export function makeDispatchExecutor(route: FixedRoute | OrdinaryRoute) {
  const { store, native, binding, joinId, generation, threadId, nudge } = route;
  const destination: Destination =
    route.kind === "ordinary"
      ? { kind: "ordinary", home: route.store.defaultHome, identity: route.store.identity }
      : {
          kind: "fixed",
          home: route.home,
          instanceId: route.instanceId,
          generationId: route.generationId,
        };
  const { home } = destination;
  const { claim, read, retire, pending, recover, settled } = journal(store, binding.address, {
    ...destination,
    threadId,
  });
  const selected = () => destinations(store)?.some((home) => sameDestination(home, destination));
  const current = () =>
    binding.runtime === "codex" &&
    binding.installation === store.installation &&
    threadId === binding.session &&
    Schema.is(DesktopId)(threadId) &&
    Schema.is(DesktopId)(joinId) &&
    native.admission?.isClosed() === false &&
    (route.kind === "ordinary"
      ? selected() === true
      : route.native.enrolled && store.current(home)) &&
    route.current();
  // Only a confirmed add in this provider lifetime confers one cleanup attempt.
  let posted: { client: string; item: string } | undefined;
  const matches = (items: readonly Queued[], client: string, item: string | null) => {
    if (item === null) return !items.some((q) => q.text.startsWith(route.nudgeHead));
    const found = items.filter(
      (q) =>
        q.id === item ||
        q.id === client ||
        q.clientUserMessageId === client ||
        q.clientUserMessageId === item
    );
    const q = found[0];
    return (
      found.length === 1 &&
      q?.id === item &&
      q.clientUserMessageId === client &&
      q.plainText &&
      q.text === nudge
    );
  };

  const execute = Effect.fn("Station.dispatch")(function* (
    { action, prior, marks }: Extract<DispatchObservation, { status: "ACTION" }>,
    decide: (key: DispatchKey) => Effect.Effect<DispatchDecision>
  ) {
    const slot = yield* claim;
    if ((yield* read(slot)) || !current() || (route.kind !== "ordinary" && !selected())) return;
    const receipt = action === "remove" ? posted : undefined;
    if ((action === "remove") !== (marks.length === 0)) return yield* invalid();
    if (action === "remove" && !receipt) return "idle" as const;
    const client = receipt?.client ?? Bun.randomUUIDv7();
    const item = receipt?.item ?? null;
    const nudgeDigest = digest(nudge);
    const key: DispatchKey = {
      binding,
      joinId,
      generation,
      operation: Bun.randomUUIDv7(),
      action,
      targetDigest: target(destination, threadId, client, item, nudgeDigest),
      prior,
    };
    const row: RecordOfAction = { key, client, item, nudgeDigest, outcome: "pending" };
    if (!Schema.is(record)(row) || !fitsDispatchReturn(key)) return yield* invalid();
    const clock = yield* Clock.Clock;
    const deadline = clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(timeout);
    let addedId: string | undefined;
    let prepared = false;
    let live = true;
    let issued = false;
    const valid = () => live && current() && clock.monotonicTimeNanosUnsafe() < deadline;
    const admit = () => {
      if (issued || !valid()) return false;
      issued = true;
      return true;
    };
    const attempt = Effect.gen(function* () {
      const queue = yield* native.openQueue;
      // Even a failed listing consumes the only cleanup attempt after helper admission.
      if (receipt) posted = undefined;
      const actions =
        route.kind === "ordinary"
          ? queue.ordinary?.boundTo(route.store) && queue.ordinary
          : queue.fixed?.boundTo(route.store, route.instanceId, home) && queue.fixed;
      if (!actions) return yield* invalid();
      const check = (coverage: readonly string[]) =>
        queue.list(threadId).pipe(
          Effect.map((items) => {
            if (!valid()) return "blocked";
            if (item === null && queue.covered?.(coverage)) return "spent";
            if (
              !matches(items, client, item) ||
              (item === null && queue.awaitingCompletion?.(threadId))
            )
              return "blocked";
            return "ready";
          })
        );
      // Observation marks can suppress work. Only the fresh grant can authorize a write.
      const initial = yield* check(marks);
      if (initial === "spent") return "idle" as const;
      if (initial !== "ready") return false;
      yield* checked(() => slot.write(JSON.stringify(row)));
      prepared = true;
      const response = yield* decide(structuredClone(key));
      const grant = yield* checked(() => decision(response));
      if (
        grant.status !== "GRANTED" ||
        !sameDispatchKey(key, grant.key) ||
        (item === null ? grant.marks.length === 0 : grant.marks.length !== 0) ||
        !valid() ||
        (yield* check(grant.marks)) !== "ready"
      )
        return false;
      if (item !== null) return yield* actions.remove(threadId, item, admit);
      const added = yield* actions.add(
        threadId,
        nudge,
        { clientUserMessageId: client, admit },
        deadline,
        grant.marks
      );
      if (
        !issued ||
        !added.id ||
        added.id === client ||
        added.clientUserMessageId !== client ||
        !added.plainText ||
        added.text !== nudge
      )
        return false;
      addedId = added.id;
      return true;
    });
    const result = yield* attempt.pipe(
      Effect.provideService(CodexRouteCurrent, valid),
      timeLimit("dispatch", timeout),
      Effect.ensuring(
        Effect.sync(() => {
          live = false;
        })
      ),
      Effect.scoped,
      Effect.result
    );
    if (!prepared) {
      if (result._tag === "Failure") return yield* result.failure;
      if (result.success === "idle") return "idle" as const;
      return;
    }
    const outcome = !issued
      ? "unused"
      : result._tag === "Success" && result.success === true
        ? "confirmed"
        : "unknown";
    const terminal = yield* retire(home, slot, row, outcome);
    if (outcome === "confirmed" && addedId) posted = { client, item: addedId };
    return terminal;
  }, Effect.scoped);

  // The provider scopes each grant to one send or spawn. A subsequent
  // borrow, including a closing retry, must observe a new predecessor.
  const bindIssue = (authority: DispatchAuthority): DaemonIssue =>
    Effect.fn("Station.daemonIssue")(function* (action, deadline, owner, thread) {
      if (
        route.kind !== "ordinary" ||
        owner !== store ||
        thread !== threadId ||
        !isIssueAction(action)
      )
        return yield* invalid();
      const clock = yield* Clock.Clock;
      const valid = () => current() && clock.monotonicTimeNanosUnsafe() < deadline;
      const slot = yield* claim;
      if ((yield* read(slot)) || !valid()) return yield* invalid();
      const observed = yield* authority.observe(binding, joinId);
      if (
        observed.status !== "ACTION" ||
        observed.action !== "add" ||
        !observed.marks.length ||
        !valid()
      )
        return yield* invalid();
      const key: DispatchKey = {
        binding,
        joinId,
        generation,
        action,
        operation: Bun.randomUUIDv7(),
        targetDigest: issueTarget(destination, threadId, action),
        prior: observed.prior,
      };
      const row = { key, outcome: "pending" } as const;
      if (!Schema.is(issueRecord)(row) || !fitsDispatchReturn(key)) return yield* invalid();

      let live = true;
      let spent = false;
      const finish = Effect.gen(function* () {
        live = false;
        // Mark spent even on a partial write. A daemon reply is never evidence
        // for retiring permission and cannot change this outcome.
        const terminal = yield* retire(home, slot, row, spent ? "unknown" : "unused");
        const result = yield* authority.retire(terminal);
        if (result.status === "CLOSED") yield* checked(() => slot.write(undefined));
      });
      // Register disarm with the intent, before decide can open a durable
      // grant. Any failed settlement leaves this exact slot for recovery.
      yield* Effect.acquireRelease(
        checked(() => slot.write(JSON.stringify(row))),
        () => Effect.ignore(finish)
      );
      const response = yield* authority.decide(structuredClone(key));
      const grant = yield* checked(() => decision(response));
      if (
        grant.status !== "GRANTED" ||
        !sameDispatchKey(key, grant.key) ||
        !grant.marks.length ||
        !valid()
      )
        return yield* invalid();
      return () => {
        if (!live) return false;
        live = false;
        spent = valid();
        return spent;
      };
    });

  return { execute, pending, recover, settled, bindIssue };
}
