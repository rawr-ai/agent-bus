import { type ConnectionOptions, connect } from "@agent-bus/pages/providers/loopback";
import { Context, Effect, Layer } from "effect";
import {
  makeObservations,
  type Observations,
} from "../../services/viewer/src/service/modules/observations/model/policy/index.ts";

export {
  MAX_CONCURRENT_READS,
  MAX_MESSAGE_BYTES,
  OPERATION_TIMEOUT_MILLIS,
  QUERY_TOOL,
} from "@agent-bus/pages/providers/loopback";
export {
  BusError,
  IdentityMismatch,
  type InvestigationFailure,
  ObservationTimeout,
  ObservationUnavailable,
  PageRejected,
} from "../../services/viewer/src/service/modules/observations/model/errors/index.ts";

export { makeObservations };
export class ObservationReader extends Context.Service<ObservationReader, Observations>()(
  "viewer/ObservationReader"
) {}

/** The guarded browser host scopes the same operations and connection as the native service. */
export const readerLayer = (options: ConnectionOptions) =>
  Layer.effect(ObservationReader)(connect(options).pipe(Effect.map(makeObservations)));
