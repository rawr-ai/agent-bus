import { sealService } from "@habitat-ai/sdk/service";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext } from "effect";
import { type Context, definition } from "./service/base";
import type { Contract } from "./service/contract";
import { router } from "./service/router";

export type Client = RouterContractClient<Contract>;

export function createClient({ deps }: Pick<Context, "deps">): Client {
  return createRouterClient(router, {
    context: {
      deps,
      scope: {},
      config: {},
      invocation: {},
      provided: {},
      "effect/context": NativeContext.empty(),
    },
  });
}

export const installationService = sealService(definition, { view: router });
