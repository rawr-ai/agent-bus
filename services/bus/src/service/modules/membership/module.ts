import { Context } from "effect";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { service } from "../../impl";
import { makeMembership, membershipOperations } from "./model/policy";

export const module = service.membership.use(({ context, next }) => {
  const { coordination, store } = context.deps;
  const membership = makeMembership(
    context.scope.ownership,
    Context.get(store.context, Ledger),
    coordination.permits,
    context.deps.native.originFor
  );
  return next({
    context: { membership: membershipOperations(membership, context.scope.timedOrient) },
  });
});
