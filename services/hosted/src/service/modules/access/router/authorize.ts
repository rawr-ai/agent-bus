import { module } from "../module";

export const authorize = module.authorize.handler(async ({ context, errors }) => {
  const actor = await context.access.authorize().catch(() => undefined);
  if (!actor || context.cancellation.aborted) throw errors.FORBIDDEN();
  return actor;
});
