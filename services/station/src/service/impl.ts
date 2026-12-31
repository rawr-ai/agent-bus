import "@habitat-ai/sdk/plugins/server/effect";
import type { EffectContext } from "@habitat-ai/sdk/effect/context";
import { implement } from "@orpc/server";
import type { StationContext as ServiceContext } from "./base.js";
import { contract } from "./contract.js";

type Context = ServiceContext & { readonly "effect/context": EffectContext<never> };

export const impl = implement(contract).$context<Context>();
export const service = impl;
