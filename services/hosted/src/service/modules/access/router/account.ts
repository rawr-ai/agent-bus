import { identifyAccount } from "../model/policy";
import { module } from "../module";

// Account control remains available after a grant is revoked.
export const account = module.account.handler(async ({ context, errors }) => {
  const entry = await identifyAccount(
    context.accounts,
    context.identify,
    context.cancellation
  ).catch(() => undefined);
  if (!entry || context.cancellation.aborted) throw errors.FORBIDDEN();
  return { principal: entry.principal };
});
