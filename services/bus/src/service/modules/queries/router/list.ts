import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const list = module.list.effect(function* ({ context, errors }) {
  return yield* context.queries.list().pipe(busFailure(errors));
});
