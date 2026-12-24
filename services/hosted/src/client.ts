import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import type { Context } from "./service/base";
import { type Contract, contract } from "./service/contract";
import { router } from "./service/router";

export { type Contract, contract };
export type Client = RouterContractClient<Contract>;

// The protected host supplies one invocation at a time through its native harness.
export function createClient({ deps, invocation }: Pick<Context, "deps" | "invocation">): Client {
  return createRouterClient(router, {
    context: { deps, invocation, scope: {}, config: {}, provided: {} },
  });
}

// Policy for the protected host's tool and Events callbacks.
export {
  bindWatchAuthority,
  hiddenFields,
  occurrenceIdentity,
  prepareHostedCall,
  previousCoverage,
  scopedBinding,
  type WatchAuthority,
} from "./service/modules/access/model/policy";
