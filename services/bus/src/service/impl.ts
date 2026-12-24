import "@habitat-ai/sdk/plugins/server/effect";
import type { EffectContext } from "@habitat-ai/sdk/effect/context";
import { implement } from "@orpc/server";
import type { Context as ServiceContext } from "./base";
import { contract } from "./contract";
import { middleware as stores } from "./middleware/stores";

type Context = ServiceContext & { readonly "effect/context": EffectContext<never> };

export const impl = implement(contract).$context<Context>();
export const service = impl.use(stores);
