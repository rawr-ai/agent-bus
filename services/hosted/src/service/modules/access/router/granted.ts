import { module } from "../module";

export const granted = module.granted.handler(({ context, input }) =>
  context.access.granted(input.principal)
);
