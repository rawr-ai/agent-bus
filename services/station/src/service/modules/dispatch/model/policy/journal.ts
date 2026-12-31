import { CodexError, type SwitchStore } from "@agent-bus/native/contract";
import { DesktopId, decodeHomeEnrollment } from "@agent-bus/protocol/switch";
import {
  DispatchKey,
  type DispatchReturn,
  fitsDispatchReturn,
  sameDispatchKey,
} from "@agent-bus/protocol/wake";
import { Effect, Schema } from "effect";

export const record = Schema.Struct({
  key: DispatchKey,
  // Recheck the original target after a wording change without retaining executable input.
  nudgeDigest: DispatchKey.fields.targetDigest,
  client: Schema.NonEmptyString,
  item: Schema.NullOr(Schema.NonEmptyString),
  outcome: Schema.Literals(["pending", "unused", "confirmed", "unknown"]),
});
export type RecordOfAction = typeof record.Type;
type Slot = Effect.Success<ReturnType<NonNullable<SwitchStore["dispatch"]>>>;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(record), {
  onExcessProperty: "error",
});
export const invalid = () =>
  new CodexError({ method: "dispatch", message: "Cannot verify fixed dispatch" });
export const checked = <A>(work: () => A) => Effect.try({ try: work, catch: invalid });
export const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
export const target = (
  instanceId: string,
  generationId: string,
  threadId: string,
  client: string,
  item: string | null,
  nudgeDigest: string
) =>
  digest(
    JSON.stringify([
      "fixed-v1",
      instanceId,
      generationId,
      threadId,
      item === null ? "add" : "remove",
      client,
      item,
      nudgeDigest,
    ])
  );

export const enrollment = (store: SwitchStore) =>
  decodeHomeEnrollment({
    installation: store.installation,
    enrollment: store.enrollment,
    currentHome: store.current,
  });

// A withdrawn assignment grants nothing. Its saved digest still identifies the
// original target in the unchanged enrollment, independently of today's routes.
export function journal(
  store: SwitchStore,
  address: string,
  route?: {
    readonly threadId: string;
    readonly home: string;
    readonly instanceId: string;
    readonly generationId: string;
  }
) {
  const claim = store.dispatch?.(address) ?? Effect.fail(invalid());
  const read = (slot: Slot) =>
    checked(() => {
      const raw = slot.read();
      if (raw === undefined) return;
      const row = decode(raw);
      const { key } = row;
      const { session } = key.binding;
      const homes = enrollment(store);
      if (
        typeof homes === "string" ||
        key.binding.address !== address ||
        key.binding.installation !== store.installation ||
        key.binding.runtime !== "codex" ||
        !Schema.is(DesktopId)(session) ||
        !Schema.is(DesktopId)(key.joinId) ||
        !fitsDispatchReturn(key) ||
        (key.action === "add") !== (row.item === null)
      )
        throw invalid();
      const matches = homes.filter(
        (h) =>
          key.targetDigest ===
          target(h.instanceId, h.oldGenerationId, session, row.client, row.item, row.nudgeDigest)
      );
      const [original] = matches;
      if (
        matches.length !== 1 ||
        !original ||
        (route &&
          (route.threadId !== session ||
            route.home !== original.home ||
            route.instanceId !== original.instanceId ||
            route.generationId !== original.oldGenerationId))
      )
        throw invalid();
      return { row, home: original.home };
    });
  // Neither a timeout nor an interrupted caller proves that the helper has exited.
  // Keep the exclusive witness through the terminal write, including on restart.
  const retire = (
    home: string,
    slot: Slot,
    row: RecordOfAction,
    outcome: DispatchReturn["outcome"]
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* store.exclusive;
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
export const outstandingActions = Effect.fn("Station.outstandingActions")(function* (
  store: SwitchStore
) {
  const addresses = yield* checked(() => {
    const found = store.dispatchAddresses?.();
    if (!found || typeof enrollment(store) === "string") throw invalid();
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
