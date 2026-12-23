import { service } from "../../impl";

export const module = service.queries.use(({ context, next }) =>
  next({ context: { queries: context.deps.coordination.queries.operations } })
);
