import { type ConnectionOptions, connect } from "@agent-bus/pages/providers/loopback";
import { Context, Effect, Layer } from "effect";
import {
  makeObservations,
  type Observations,
} from "../services/viewer/src/service/modules/observations/model/policy/index.ts";

export { MAX_MESSAGE_BYTES } from "@agent-bus/pages/providers/loopback";
export { ObservationUnavailable } from "../services/viewer/src/service/modules/observations/model/errors/index.ts";

export class ObservationReader extends Context.Service<ObservationReader, Observations>()(
  "viewer/ObservationReader"
) {}

/** Expose the observation policy directly for read and projection tests. */
export const readerLayer = (options: ConnectionOptions) =>
  Layer.effect(ObservationReader)(connect(options).pipe(Effect.map(makeObservations)));
