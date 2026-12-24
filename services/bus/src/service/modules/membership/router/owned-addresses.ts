import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const ownedAddresses = module.ownedAddresses.effect(function* ({ input, context, errors }) {
  return yield* context.membership.ownedAddresses(input).pipe(busFailure(errors));
});
