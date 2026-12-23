import { service } from "../../impl";

export const module = service.queries.use(({ context, next }) =>
  next({ context: { queries: context.scope.queries } })
);
