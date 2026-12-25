import { sealService } from "@habitat-ai/sdk/service";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext } from "effect";
import { type Context, definition } from "./service/base";
import { type Contract, contract } from "./service/contract";
import { router } from "./service/router";

export { type Contract, contract };
export type Client = RouterContractClient<Contract>;
/** The four flat procedures exposed by the viewer RPC adapter. */
export type ViewerClient = Client["observations"];
type CreateClientOptions = Pick<Context, "deps">;

function context({ deps }: CreateClientOptions): Context {
  return { deps, scope: {}, config: {}, invocation: {}, provided: {} };
}

export function createClient(options: CreateClientOptions): Client {
  return createRouterClient(router, {
    context: { ...context(options), "effect/context": NativeContext.empty() },
  });
}

export const viewerService = sealService(definition, {
  contract,
  construct: ({ clients, deps }) => ({
    kind: "service.client.construction-bound",
    serviceId: definition.id,
    withInvocation: () =>
      clients.bind({
        context: () => context({ deps }),
        createNativeClient: (options) => createRouterClient(router, options),
      }),
  }),
});
