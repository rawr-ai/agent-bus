import type { ORPCErrorConstructorMap } from "@orpc/contract";
import { Cause, Effect, Exit } from "effect";
import type { failures } from "../../../../contract";
import type {
  InvestigationFailure,
  ObservationTimeout,
  ObservationUnavailable,
} from "./observation";

// oRPC squashes a failed Effect to one reason. Inspect the entire exit first,
// keeping the read interruptible while its scope closes and we classify it.
export const observationResult = <A, E extends InvestigationFailure, F>(
  read: Effect.Effect<A, E>,
  errors: ORPCErrorConstructorMap<typeof failures>,
  refusal: (error: E) => F
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(restore(read));
      if (Exit.isSuccess(result)) return result.value;
      if (Cause.hasInterruptsOnly(result.cause))
        return yield* Effect.fail(errors.OBSERVATION_CANCELLED({}));
      const reasons = result.cause.reasons;
      const first = reasons[0];
      if (
        first &&
        Cause.isFailReason(first) &&
        reasons.every(
          (reason) => Cause.isFailReason(reason) && reason.error._tag === first.error._tag
        )
      )
        return yield* Effect.fail(refusal(first.error));
      return yield* Effect.die(new Error("Observation failed"));
    })
  );

export const unavailable =
  (errors: ORPCErrorConstructorMap<typeof failures>) =>
  (failure: ObservationUnavailable | ObservationTimeout) =>
    failure._tag === "ObservationTimeout"
      ? errors.OBSERVATION_TIMEOUT({})
      : errors.UPSTREAM_UNAVAILABLE({});
export {
  BusError,
  type Failure,
  IdentityMismatch,
  type InvestigationFailure,
  ObservationTimeout,
  ObservationUnavailable,
  PageRejected,
} from "./observation";
