import { Context } from "effect";
import { Bus } from "../../../../../../src/Bus.ts";
import { orientationOperations } from "../../../../../../src/participant-operations.ts";
import { service } from "../../impl";

export const module = service.orientation.use(({ context, next }) => {
  const { coordination, store } = context.deps;
  const orientation = orientationOperations(
    Context.add(store.context, Bus, coordination.bus),
    coordination.queries.pool
  );
  return next({ context: { orientation } });
});
