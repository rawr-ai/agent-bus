import { Effect, Exit, Latch, Scope } from "effect";
import {
  CodexError,
  type HomeActivity,
  type HomeAdmission,
  type OrdinaryStore,
} from "../../contract.ts";
import type { HelperGate } from "./helper-admission.ts";

/** One lifetime per verified home. Only the owner can close it. Never reopen a retired provider. */
export function makeAdmission(
  activity?: HomeActivity,
  helper?: HelperGate,
  ordinary?: OrdinaryStore
) {
  // A restored fence must be closed before the first sweep. A fresh gate
  // cannot resolve a predecessor's outstanding journal marker.
  let closed = activity !== undefined && !activity.current();
  let active = 0;
  let helpers = 0;
  let lost = false;
  const idle = Latch.makeUnsafe();
  const unanswered = { adds: 0, removals: 0, resumes: 0 };
  const refused = new CodexError({ method: "admission", message: "Codex home closed to new work" });
  const settle = () => {
    if (closed && active === 0) idle.openUnsafe();
  };
  const admission: HomeAdmission = {
    isClosed: () =>
      closed ||
      (ordinary && !ordinary.current(ordinary.defaultHome)) ||
      !record((journal) => journal.current()),
    isDrained: () => closed && active === 0,
    lostEvidence: () => lost,
    close: Effect.sync(() => {
      closed = true;
      settle();
    }),
    drained: Effect.map(idle.await, () => ({ ...unanswered })),
  };
  // A failed journal operation retires this gate. Leave the durable activity
  // marker in place rather than attesting to a batch with missing observations.
  settle();
  const record = (update: (activity: HomeActivity) => boolean | void) => {
    if (!activity) return true;
    if (lost) return false;
    try {
      return update(activity) !== false;
    } catch {
      try {
        activity.hazard?.("conflict");
      } catch {
        // A failed store cannot produce a settlement in this writer.
      }
      lost = true;
      closed = true;
      settle();
      return false;
    }
  };
  const enter = Effect.suspend(() => {
    if (admission.isClosed()) return Effect.fail(refused);
    if (active === 0 && !record((journal) => journal.enter())) return Effect.fail(refused);
    active++;
    return Effect.void;
  });
  const leave = () =>
    Effect.sync(() => {
      active--;
      if (active === 0 && activity) record((journal) => journal.leave({ ...unanswered, helpers }));
      settle();
    });
  return {
    admission,
    unanswered,
    enrolled: activity !== undefined,
    ordinary,
    shared: ordinary?.shared ?? activity?.shared,
    helper,
    verifyHelper: (codex: string | undefined) =>
      ordinary
        ? ordinary.verifyHelper(codex)
        : record((a) => {
            if (a.verifyHelper && !a.verifyHelper(codex)) a.hazard?.("unsupported");
          }),
    record,
    uncertainHelper: () => {
      helpers++;
    },
    /** Register before allocating the helper so its finalizer runs before leave. */
    acquire: Effect.acquireRelease(enter, leave),
    use: <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(enter, () => work, leave),
    refused,
  };
}

export type Admission = ReturnType<typeof makeAdmission>;

/** Stop the provider-owned loads before waiting for all scopes to finish. */
export const releaseHome = (scope: Scope.Closeable, admission?: HomeAdmission) =>
  Effect.gen(function* () {
    if (admission) yield* admission.close;
    yield* Scope.close(scope, Exit.void);
    if (admission) yield* admission.drained;
  });
