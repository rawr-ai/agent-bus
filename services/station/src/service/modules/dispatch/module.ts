import { service } from "../../impl.js";

export const module = service.dispatch.use(({ context, next }) =>
  next({
    context: {
      authority: context.deps.authority,
      station: context.scope,
    },
  })
);
