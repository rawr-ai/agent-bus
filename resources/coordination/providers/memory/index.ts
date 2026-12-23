import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect } from "effect";
import { coordinationResource } from "../../runtime.ts";
import { addressPermits, queryPool } from "./permits.ts";

export const memoryProvider = (draining: Effect.Effect<void>) =>
  defineRuntimeProvider({
    id: "bus.coordination.memory",
    title: "Writer coordination",
    provides: coordinationResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.sync(() => ({ permits: addressPermits(), pool: queryPool(), draining })),
        release: () => Effect.void,
      }),
  });
