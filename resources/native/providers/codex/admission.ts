import { Effect, Exit, Latch, Scope } from "effect";
import { CodexError, type HomeAdmission } from "../../contract.ts";

/** One lifetime per verified home. Only the owner can close it. Never reopen a retired provider. */
export function makeAdmission() {
  let closed = false;
  let active = 0;
  const idle = Latch.makeUnsafe();
  const unanswered = { adds: 0, removals: 0, resumes: 0 };
  const refused = new CodexError({ method: "admission", message: "Codex home closed to new work" });
  const settle = () => {
    if (closed && active === 0) idle.openUnsafe();
  };
  const admission: HomeAdmission = {
    isClosed: () => closed,
    isDrained: () => closed && active === 0,
    close: Effect.sync(() => {
      closed = true;
      settle();
    }),
    drained: Effect.map(idle.await, () => ({ ...unanswered })),
  };
  const enter = Effect.suspend(() => {
    if (closed) return Effect.fail(refused);
    active++;
    return Effect.void;
  });
  const leave = () =>
    Effect.sync(() => {
      active--;
      settle();
    });
  return {
    admission,
    unanswered,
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
