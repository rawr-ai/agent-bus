import { service } from "../../impl.js";

export const module = service.homes.use(({ context, next }) =>
  next({
    context: {
      home:
        "inspection" in context.deps && "journal" in context.scope
          ? { journal: context.scope.journal, inspection: context.deps.inspection }
          : undefined,
    },
  })
);
