import { formatNudge, nudgeHead } from "@agent-bus/protocol/wake";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext } from "effect";
import type { Context, HomeContext, RecoveryContext } from "./service/base.js";
import type { Contract } from "./service/contract.js";
import {
  type FixedRoute,
  makeFixedExecutor,
} from "./service/modules/dispatch/model/policy/index.js";
import { router } from "./service/router.js";

export type Deps = Context["deps"];
export type Client = RouterContractClient<Contract>;
type Recovery = RecoveryContext["deps"] & RecoveryContext["scope"];
type Home = HomeContext["deps"] & HomeContext["scope"];
type Fixed = Deps & { readonly route: DispatchRoute };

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

function select(options: Recovery | Fixed | Home) {
  if ("inspection" in options)
    return { deps: { inspection: options.inspection }, scope: { journal: options.journal } };
  if ("route" in options)
    return { deps: { authority: options.authority }, scope: fixedScope(options.route) };
  return { deps: { authority: options.authority }, scope: { store: options.store } };
}

export function createClient(options: Home): Pick<Client, "homes">;
/** A journal-only caller can report outstanding actions but cannot dispatch. */
export function createClient(options: Recovery): {
  dispatch: Pick<Client["dispatch"], "outstanding" | "retire">;
};
export function createClient(options: Fixed): { dispatch: Pick<Client["dispatch"], "dispatch"> };
export function createClient(options: Recovery | Fixed | Home): Client {
  return createRouterClient(router, {
    context: {
      ...select(options),
      config: {},
      invocation: {},
      provided: {},
      "effect/context": NativeContext.empty(),
    },
  });
}
