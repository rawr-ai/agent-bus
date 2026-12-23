import { sealService } from "@habitat-ai/sdk/service";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext } from "effect";
import { type Context, definition } from "./service/base";
import { type Contract, contract } from "./service/contract";
import { router } from "./service/router";

export { type Contract, contract };
export type Client = RouterContractClient<Contract>;
type CreateClientOptions = Pick<Context, "deps"> & { invocation?: Context["invocation"] };

function context({ deps, invocation = {} }: CreateClientOptions): Context {
  return { deps, scope: {}, config: {}, invocation, provided: {} };
}

export function createClient(options: CreateClientOptions): Client {
  return createRouterClient(router, {
    context: { ...context(options), "effect/context": NativeContext.empty() },
  });
}

export const busService = sealService(definition, {
  contract,
  construct: ({ clients, deps }) => ({
    kind: "service.client.construction-bound",
    serviceId: definition.id,
    withInvocation: ({ invocation }) =>
      clients.bind({
        context: () => context({ deps, invocation }),
        createNativeClient: (options) => createRouterClient(router, options),
      }),
  }),
});
