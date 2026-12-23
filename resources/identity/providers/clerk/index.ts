import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import type { ResourceRequirement } from "@habitat-ai/sdk/runtime/resources";
import { Effect, ManagedRuntime } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import type { Identity } from "../../contract.ts";
import { identityResource } from "../../runtime.ts";

export type OpenIdentity = (
  http: ManagedRuntime.ManagedRuntime<HttpClient.HttpClient, never>
) => Promise<Identity>;
export const identityProvider = (open: OpenIdentity, requires: readonly ResourceRequirement[]) =>
  defineRuntimeProvider({
    id: "bus.identity.clerk",
    title: "Hosted identity and grants",
    provides: identityResource,
    requires,
    build: () => {
      const http = ManagedRuntime.make(FetchHttpClient.layer);
      const dispose = () => Effect.promise(() => http.dispose());
      return providerFx.acquireRelease({
        acquire: Effect.tryPromise(() => open(http)).pipe(Effect.onError(dispose)),
        release: dispose,
      });
    },
  });
