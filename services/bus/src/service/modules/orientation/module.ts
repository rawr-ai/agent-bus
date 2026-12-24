import { service } from "../../impl";
import { makeDesignation, orientationOperations } from "./model/policy";

export const module = service.orientation.use(({ context, next }) => {
  const { coordination } = context.deps;
  const writes = makeDesignation(
    context.scope.ownership,
    coordination.permits,
    context.provided.orientation,
    context.deps.native.originFor
  );
  return next({
    context: { orientation: orientationOperations(writes, context.scope.timedOrient) },
  });
});
