import type { ORPCErrorConstructorMap } from "@orpc/contract";
import type { failures } from "../../../../contract";
import type { ObservationTimeout, ObservationUnavailable } from "./observation";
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
