import { Effect } from "effect";
import { stationIdentity } from "../model/policy";
import { module } from "../module";

export const station = module.station.effect(function* ({ input, context, errors }) {
  return yield* stationIdentity(context.files, input).pipe(
    Effect.mapError((error) => errors[error._tag]({ message: error.message }))
  );
});
