import { service } from "../../impl";

export const module = service.commands.use(({ context, next }) =>
  next({ context: { upstream: context.deps.upstream } })
);
