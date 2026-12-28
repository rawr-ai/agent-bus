import { base } from "../base";
import { directory } from "../db/stores/rex";

export const middleware = base.middleware(({ context, next }) =>
  next({ context: { provided: { ...context.provided, links: directory(context.deps.database) } } })
);
