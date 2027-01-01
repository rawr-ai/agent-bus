import {
  CodexError,
  type DispatchStore,
  type OrdinaryStore,
  type SwitchStore,
} from "@agent-bus/native/contract";
import { DesktopId, decodeHomeEnrollment } from "@agent-bus/protocol/switch";
import {
  DispatchKey,
  type DispatchReturn,
  fitsDispatchReturn,
  isIssueAction,
  isQueueAction,
  sameDispatchKey,
} from "@agent-bus/protocol/wake";
import { Effect, Schema } from "effect";

export const record = Schema.Struct({
  key: DispatchKey.check(Schema.makeFilter((key) => isQueueAction(key.action))),
  // Recheck the original target after a wording change without retaining executable input.
  nudgeDigest: DispatchKey.fields.targetDigest,
  client: Schema.NonEmptyString,
  item: Schema.NullOr(Schema.NonEmptyString),
  outcome: Schema.Literals(["pending", "unused", "confirmed", "unknown"]),
});
export type RecordOfAction = typeof record.Type;
// The daemon right authorizes one synchronous issue, never a native result.
// It cannot supply a queue receipt, or be recovered as a queue command.
export const issueRecord = Schema.Struct({
  key: DispatchKey.check(Schema.makeFilter((key) => isIssueAction(key.action))),
  outcome: Schema.Literals(["pending", "unused", "unknown"]),
});
type Slot = Effect.Success<ReturnType<NonNullable<DispatchStore["dispatch"]>>>;
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([record, issueRecord])),
  {
    onExcessProperty: "error",
  }
);
export const invalid = () =>
  new CodexError({ method: "dispatch", message: "Cannot verify dispatch" });
export const checked = <A>(work: () => A) => Effect.try({ try: work, catch: invalid });
export const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
type Store = SwitchStore | OrdinaryStore;
export type Destination =
  | { readonly kind: "ordinary"; readonly home: string; readonly identity: string }
  | {
      readonly kind: "fixed";
      readonly home: string;
      readonly instanceId: string;
      readonly generationId: string;
    };

export function sameDestination(a: Destination, b: Destination) {
  if (a.home !== b.home) return false;
  return a.kind === "ordinary"
    ? b.kind === "ordinary" && a.identity === b.identity
    : b.kind === "fixed" && a.instanceId === b.instanceId && a.generationId === b.generationId;
}

export const target = (
  destination: Destination,
  threadId: string,
  client: string,
  item: string | null,
  nudgeDigest: string
) =>
  digest(
    JSON.stringify([
      ...(destination.kind === "ordinary"
        ? ["ordinary-v1", destination.home, destination.identity]
        : ["fixed-v1", destination.instanceId, destination.generationId]),
      threadId,
      item === null ? "add" : "remove",
      client,
      item,
      nudgeDigest,
    ])
  );

export const issueTarget = (
  destination: Destination,
  threadId: string,
  action: DispatchKey["action"]
) => {
  if (destination.kind !== "ordinary" || !isIssueAction(action)) throw invalid();
  return digest(
    JSON.stringify(["ordinary-issue-v1", destination.home, destination.identity, threadId, action])
  );
};

export function destinations(store: Store): readonly Destination[] | undefined {
  if ("kind" in store) {
    const { kind, defaultHome: home, identity } = store;
    if (
      kind !== "ordinary" ||
      !home ||
      !Schema.is(Schema.NonEmptyString)(identity) ||
      !store.current(home)
    )
      return;
    return [{ kind, home, identity }];
  }
  const homes = decodeHomeEnrollment({
    installation: store.installation,
    enrollment: store.enrollment,
    currentHome: store.current,
  });
  if (typeof homes === "string") return;
  return homes.map(({ home, instanceId, oldGenerationId }) => ({
    kind: "fixed",
    home,
    instanceId,
    generationId: oldGenerationId,
  }));
}

// A withdrawn assignment grants nothing. Its saved digest still identifies the
// original local target independently of today's routes.
export function journal(
  store: Store,
  address: string,
  route?: Destination & { readonly threadId: string }
) {
  const claim = store.dispatch?.(address) ?? Effect.fail(invalid());
  const read = (slot: Slot) =>
    checked(() => {
      const raw = slot.read();
      if (raw === undefined) return;
      const row = decode(raw);
      const { key } = row;
      const { session } = key.binding;
      const homes = destinations(store);
      if (
        !homes ||
        key.binding.address !== address ||
        key.binding.installation !== store.installation ||
        key.binding.runtime !== "codex" ||
        !Schema.is(DesktopId)(session) ||
        !Schema.is(DesktopId)(key.joinId) ||
        !fitsDispatchReturn(key) ||
        ("item" in row && (key.action === "add") !== (row.item === null))
      )
        throw invalid();
      const matches = homes.filter(
        (home) =>
          key.targetDigest ===
          ("item" in row
            ? target(home, session, row.client, row.item, row.nudgeDigest)
            : issueTarget(home, session, key.action))
      );
      const [original] = matches;
      if (
        matches.length !== 1 ||
        !original ||
        (route && (route.threadId !== session || !sameDestination(route, original)))
      )
        throw invalid();
      return { row, home: original.home };
    });
  // Queue helpers can outlive the writer, so keep their exclusive exit witness
  // through the terminal write. A daemon issue callback exists only inside
  // this writer's address claim and is disarmed before releasing the claim.
  const retire = (
    home: string,
    slot: Slot,
    row: RecordOfAction | typeof issueRecord.Type,
    outcome: DispatchReturn["outcome"]
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        if ("item" in row) yield* store.exclusive;
        yield* checked(() => {
          if (!store.current(home)) throw invalid();
          slot.write(JSON.stringify({ ...row, outcome }));
        });
        return { key: row.key, outcome };
      })
    );

  const pending = Effect.scoped(
    Effect.gen(function* () {
      const slot = yield* claim;
      return (yield* read(slot))?.row.key;
    })
  );
  const recover = Effect.fn("Station.recoverDispatch")(function* (key: DispatchKey) {
    const slot = yield* claim;
    const saved = yield* read(slot);
    if (!saved || !sameDispatchKey(saved.row.key, key)) return yield* invalid();
    const { row, home } = saved;
    if (row.outcome !== "pending") return { key: row.key, outcome: row.outcome };
    return yield* retire(home, slot, row, "unknown");
  }, Effect.scoped);

  const settled = Effect.fn("Station.settleDispatch")(function* (key: DispatchKey) {
    const slot = yield* claim;
    const saved = yield* read(slot);
    if (!saved) return;
    const { row } = saved;
    if (row.outcome === "pending" || !sameDispatchKey(row.key, key)) return yield* invalid();
    yield* checked(() => slot.write(undefined));
  }, Effect.scoped);
  return { claim, read, retire, pending, recover, settled };
}

// Discovery cannot settle a slot or convey permission to act on its contents.
export const outstandingActions = Effect.fn("Station.outstandingActions")(function* (store: Store) {
  const addresses = yield* checked(() => {
    const found = store.dispatchAddresses?.();
    if (!found || !destinations(store)) throw invalid();
    return found;
  });
  return yield* Effect.forEach(addresses, (address) =>
    Effect.gen(function* () {
      const key = yield* journal(store, address).pending;
      if (!key) return yield* invalid();
      return { address, operation: key.operation };
    })
  );
});
