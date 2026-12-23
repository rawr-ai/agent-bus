import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const peers = module.peers.effect(function* ({ context, errors }) {
  return yield* context.queries.peers().pipe(Effect.mapError(busFailure(errors)));
});
