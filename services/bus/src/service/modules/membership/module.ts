import { Context } from "effect";
import { originFor } from "../../../../../../src/Bus.ts";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { orientationReader } from "../../../../../../src/participant-operations.ts";
import { QueryGateway } from "../../../../../../src/Query.ts";
import { service } from "../../impl";
import { makeMembership, membershipOperations } from "./model/policy";

export const module = service.membership.use(({ context, next }) => {
  const { coordination, store } = context.deps;
  const timedOrient = orientationReader(
    Context.get(store.context, QueryGateway),
    coordination.pool
  );
  const membership = makeMembership(
    context.scope.ownership,
    Context.get(store.context, Ledger),
    coordination.permits,
    originFor
  );
  return next({
    context: { membership: membershipOperations(membership, timedOrient) },
  });
});
