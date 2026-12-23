import { Effect } from "effect";
import { module } from "../module";

export const peers = module.peers.effect(function* ({ context, errors }) {
  return yield* context.upstream
    .peers()
    .pipe(Effect.mapError(({ message }) => errors.BUS_CALL({ message })));
});
