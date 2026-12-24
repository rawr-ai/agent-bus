import { hasGrant } from "../model/policy";
import { module } from "../module";

export const granted = module.granted.handler(async ({ context, input }) => {
  const entry = context.accounts.find((item) => item.principal === input.principal);
  if (!entry) return false;
  const allowed = await hasGrant(entry, context.resource, context.cancellation).catch(() => false);
  return allowed && !context.cancellation.aborted;
});
