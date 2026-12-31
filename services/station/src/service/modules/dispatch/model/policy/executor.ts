import {
  CodexRouteCurrent,
  type DesktopQueue,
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
  sameDispatchKey,
  type WakeBinding,
} from "@agent-bus/protocol/wake";
import { Clock, Duration, Effect, Schema } from "effect";

import {
  checked,
  digest,
  enrollment,
  invalid,
  journal,
  type RecordOfAction,
  record,
  target,
} from "./journal.ts";

export interface FixedRoute {
  readonly store: SwitchStore;
  readonly native: DesktopQueue;
  readonly instanceId: string;
  readonly home: string;
  readonly generationId: string;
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
export function makeFixedExecutor(route: FixedRoute) {
  const {
    store,
    native,
    binding,
    joinId,
    generation,
    threadId,
    home,
    instanceId,
    generationId,
    nudge,
  } = route;
  const { claim, read, retire, pending, recover, settled } = journal(store, binding.address, route);
  const enrolled = () => {
    const homes = enrollment(store);
    return (
      typeof homes !== "string" &&
      homes.some(
        (h) => h.instanceId === instanceId && h.home === home && h.oldGenerationId === generationId
      )
    );
  };
  const current = () =>
    binding.runtime === "codex" &&
    binding.installation === store.installation &&
    threadId === binding.session &&
    Schema.is(DesktopId)(threadId) &&
    Schema.is(DesktopId)(joinId) &&
    native.enrolled &&
    !native.admission.isClosed() &&
    store.current(home) &&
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

  const execute = Effect.fn("Station.fixedDispatch")(function* (
    { action, prior, marks }: Extract<DispatchObservation, { status: "ACTION" }>,
    decide: (key: DispatchKey) => Effect.Effect<DispatchDecision>
  ) {
    const slot = yield* claim;
    if ((yield* read(slot)) || !current() || !enrolled()) return;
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
      targetDigest: target(instanceId, generationId, threadId, client, item, nudgeDigest),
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
      if (!queue.fixed?.boundTo(store, instanceId, home)) return yield* invalid();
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
      if (item !== null) return yield* queue.fixed.remove(threadId, item, admit);
      const added = yield* queue.fixed.add(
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
      timeLimit("fixed dispatch", timeout),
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

  return { execute, pending, recover, settled };
}
