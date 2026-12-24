import { Context } from "effect";
import { Ledger } from "../../../../../../src/Ledger.ts";
import { QueryGateway } from "../../../../../../src/Query.ts";
import { service } from "../../impl";
import { makeDesignation, orientationOperations } from "./model/policy";

export const module = service.orientation.use(({ context, next }) => {
  const { coordination, store } = context.deps;
  const writes = makeDesignation(
    context.scope.ownership,
    coordination.permits,
    Context.get(store.context, Ledger),
    Context.get(store.context, QueryGateway),
    context.deps.native.originFor
  );
  return next({
    context: { orientation: orientationOperations(writes, context.scope.timedOrient) },
  });
});
