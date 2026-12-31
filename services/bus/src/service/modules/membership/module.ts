import { service } from "../../impl";
import { makeMembership, membershipOperations } from "./model/policy";

export const module = service.membership.use(({ context, next }) => {
  const { coordination } = context.deps;
  const membership = makeMembership(
    context.station.ownership,
    context.scope.ledger,
    coordination.permits,
    context.originFor
  );
  return next({
    context: { membership: membershipOperations(membership, context.scope.timedOrient) },
  });
});
