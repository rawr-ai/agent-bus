import { hasGrant, identifyAccount, validCorrelation } from "../model/policy";
import { module } from "../module";

export const authorize = module.authorize.handler(async ({ context, errors }) => {
  try {
    const entry = await identifyAccount(context.accounts, context.identify, context.cancellation);
    if (
      entry &&
      (await hasGrant(entry, context.resource, context.cancellation)) &&
      !context.cancellation.aborted
    ) {
      return {
        principal: entry.principal,
        ...(validCorrelation(context.conversation)
          ? { session: entry.session(context.conversation) }
          : {}),
      };
    }
  } catch {
    // Keep provider failures and malformed private grant data out of public errors.
  }
  throw errors.FORBIDDEN();
});
