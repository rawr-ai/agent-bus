import { observationResult, unavailable } from "../model/errors";
import { module } from "../module";
export const peers = module.peers.effect(function* ({ context, errors }) {
  return yield* observationResult(context.observations.peers(), errors, unavailable(errors));
});
