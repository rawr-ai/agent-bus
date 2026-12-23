import { Effect } from "effect";
import { unavailable } from "../model/errors";
import { module } from "../module";
export const peers = module.peers.effect(function* ({ context, errors }) {
  return yield* context.observations.peers().pipe(Effect.mapError(unavailable(errors)));
});
