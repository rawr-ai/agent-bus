import { service } from "../../impl";

export const module = service.rex.use(({ context, next }) =>
  next({
    context: {
      installation: {
        files: context.deps.files,
        history: context.deps.history,
        rex: context.deps.rex,
        links: context.provided.links,
      },
    },
  })
);
