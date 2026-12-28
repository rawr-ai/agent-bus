import { module } from "../module";

// Account control remains available after a grant is revoked.
export const account = module.account.handler(async ({ context, errors }) => {
  const entry = await context.access.account();
  if (!entry || context.cancellation.aborted) throw errors.FORBIDDEN();
  return { principal: entry.principal };
});
