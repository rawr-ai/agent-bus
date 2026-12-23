import { Context } from "effect";
import { Bus } from "../../../../../../src/Bus.ts";
import {
  membershipOperations,
  orientationOperations,
} from "../../../../../../src/participant-operations.ts";
import { service } from "../../impl";

export const module = service.membership.use(({ context, next }) => {
  const { coordination, store } = context.deps;
  const orientation = orientationOperations(
    Context.add(store.context, Bus, context.scope.bus),
    coordination.pool
  );
  return next({
    context: { membership: membershipOperations(context.scope.bus, orientation.withOrientation) },
  });
});
