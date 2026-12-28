import { service } from "../../impl";
import { makeMembership, membershipOperations } from "./model/policy";

export const module = service.membership.use(({ context, next }) => {
  const { coordination } = context.deps;
  const membership = makeMembership(
    context.scope.ownership,
    context.scope.ledger,
    coordination.permits,
    context.deps.native.originFor
  );
  return next({
    context: { membership: membershipOperations(membership, context.scope.timedOrient) },
  });
});
