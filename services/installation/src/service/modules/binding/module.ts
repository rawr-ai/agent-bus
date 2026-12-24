import { service } from "../../impl";

export const module = service.binding.use(({ context, next }) =>
  next({ context: { files: context.deps.files, history: context.deps.history } })
);
