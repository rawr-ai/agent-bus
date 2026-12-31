import { service } from "../../impl";
import { makeDesignation, orientationOperations } from "./model/policy";

export const module = service.orientation.use(({ context, next }) => {
  const { coordination } = context.deps;
  const writes = makeDesignation(
    context.station.ownership,
    coordination.permits,
    context.provided.orientation,
    context.originFor
  );
  return next({
    context: { orientation: orientationOperations(writes, context.scope.timedOrient) },
  });
});
