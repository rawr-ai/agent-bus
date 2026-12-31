import { formatNudge, nudgeHead } from "@agent-bus/protocol/wake";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext } from "effect";
import type { Context } from "./service/base.js";
import type { Contract } from "./service/contract.js";
import {
  type FixedRoute,
  makeFixedExecutor,
} from "./service/modules/dispatch/model/policy/index.js";
import { router } from "./service/router.js";

export type Deps = Context["deps"];
export type Client = RouterContractClient<Contract>;

type DispatchRoute = Omit<FixedRoute, "nudge" | "nudgeHead">;

function fixedScope(route: DispatchRoute): Context["scope"] {
  const binding = { ...route.binding };
  const executor = makeFixedExecutor({
    ...route,
    binding,
    nudge: formatNudge(binding.address),
    nudgeHead: nudgeHead(binding.address),
  });
  return { executor, binding, joinId: route.joinId };
}

/** Construct once per fixed route. Only this executor remembers its own confirmed add. */
export function createClient({
  route,
  authority,
}: Deps & { readonly route: DispatchRoute }): Client {
  return createRouterClient(router, {
    context: {
      deps: { authority },
      scope: fixedScope(route),
      config: {},
      invocation: {},
      provided: {},
      "effect/context": NativeContext.empty(),
    },
  });
}
