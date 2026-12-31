import type { FixedInspection, SwitchStore } from "@agent-bus/native/contract";
import {
  acceptedId,
  clear,
  data,
  marker,
  nonce,
  recoverable,
  reservations,
  scopeKey,
  validSubmissions,
} from "@agent-bus/protocol/home-journal";
import { decodeHomeEnrollment } from "@agent-bus/protocol/switch";
import { Effect, Schema } from "effect";

const strict = { onExcessProperty: "error" } as const;
const decodeData = Schema.decodeUnknownSync(Schema.fromJsonString(data), strict);
const decodeScope = Schema.decodeUnknownSync(Schema.fromJsonString(marker), strict);
const decodeDesktops = Schema.decodeUnknownSync(reservations, strict);
const unresolved = { status: "unresolved" } as const;

function snapshot(store: SwitchStore, instanceId: string) {
  const homes = decodeHomeEnrollment({
    installation: store.installation,
    enrollment: store.enrollment,
    currentHome: store.current,
  });
  if (typeof homes === "string") return unresolved;
  const home = homes.find((h) => h.instanceId === instanceId);
  if (!home || store.dispatchAddresses?.().length !== 0) return unresolved;

  // Only a previously enrolled fixed Desktop with a separate lifetime marker qualifies.
  const saved = new Map(store.read().map(({ key, value }) => [key, value]));
  const { addresses, sessions } = decodeDesktops(saved.get("@desktops"));
  const { history, submissions } = decodeData(saved.get(instanceId));
  const scope = decodeScope(saved.get(scopeKey(instanceId)));
  if (
    !addresses.length ||
    !sessions.length ||
    history.length ||
    !validSubmissions(submissions, true) ||
    submissions.some((row) => !sessions.includes(row.threadId))
  )
    return unresolved;

  const reserved = submissions.filter((row) => row.disposition === "reserved");
  const { cohortId, revision, active, comparisons, hazard, unanswered } = scope;
  if (
    !active &&
    !comparisons &&
    !hazard &&
    !reserved.length &&
    !Object.values(unanswered).some(Boolean)
  )
    return { status: "clear" } as const;
  if (!cohortId || !recoverable(scope, reserved)) return unresolved;
  return {
    status: "required",
    request: { instanceId, oldGenerationId: home.oldGenerationId, cohortId, revision },
    home: home.home,
    scope,
    saved,
    submissions,
    reservation: reserved[0],
  } as const;
}

export const inspectHome = (store: SwitchStore, instanceId: string) =>
  Effect.try(() => {
    const state = snapshot(store, instanceId);
    return state.status === "required"
      ? ({ status: state.status, request: state.request } as const)
      : state;
  }).pipe(Effect.orElseSucceed(() => unresolved));

type Request = Extract<ReturnType<typeof snapshot>, { status: "required" }>["request"];

export const settleHome = Effect.fn("Station.settleHome")(
  function* (
    store: SwitchStore,
    inspection: FixedInspection,
    { instanceId, oldGenerationId, cohortId, revision }: Request
  ) {
    const fd = yield* store.exclusive;
    const state = yield* Effect.try(() => snapshot(store, instanceId));
    if (
      state.status !== "required" ||
      state.request.oldGenerationId !== oldGenerationId ||
      state.request.cohortId !== cohortId ||
      state.request.revision !== revision
    )
      return unresolved;

    const { home, scope, saved, submissions, reservation } = state;
    const current = () => store.current(home) && store.dispatchAddresses?.().length === 0;
    const guard = yield* inspection(instanceId, home, fd, current);
    const authorized = () => current() && guard.current();
    if (!(yield* Effect.try(authorized))) return unresolved;
    const changes = new Map<string, string>();
    if (reservation) {
      const items = yield* guard.list(reservation.threadId);
      // A positive observation establishes acceptance even if pickup follows immediately.
      const queueId = acceptedId(reservation, items, submissions);
      if (!queueId) return unresolved;
      const rows = submissions.map((row) =>
        row === reservation ? { ...row, disposition: "pending", queueId } : row
      );
      changes.set(instanceId, JSON.stringify({ history: [], submissions: rows }));
    }
    changes.set(
      scopeKey(instanceId),
      JSON.stringify({
        ...scope,
        active: false,
        unanswered: clear,
        cohortId: null,
        revision: nonce(),
      })
    );

    return yield* Effect.try(() => {
      // Compare the original bytes before the synchronous write. SQLite checks
      // authorization again after applying the changes, while it can still roll back.
      const rows = store.read();
      if (
        !authorized() ||
        rows.length !== saved.size ||
        rows.some(({ key, value }) => saved.get(key) !== value)
      )
        return unresolved;
      store.commit(changes, authorized);
      return { status: "settled" } as const;
    });
  },
  Effect.scoped,
  Effect.orElseSucceed(() => unresolved)
);
