import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Exit, Scope } from "effect";
import { nativeResource } from "../../runtime.ts";
import { releaseHome } from "./admission.ts";
import { codexConnections } from "./connections.ts";
import { makeOriginFor } from "./origin";

export interface CodexOptions {
  readonly executable: string | undefined;
  readonly ownerInstance: string | undefined;
}

export const codexProvider = (options: CodexOptions, connect = codexConnections) =>
  defineRuntimeProvider({
    id: "bus.native.codex",
    title: "Codex queue and daemon",
    provides: nativeResource,
    requires: [],
    build: () => {
      const scope = Scope.makeUnsafe();
      return providerFx.acquireRelease({
        acquire: Effect.sync(() => ({
          ...connect(options.executable, scope, options.ownerInstance),
          originFor: makeOriginFor(),
        })).pipe(Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))),
        release: ({ admission }) => releaseHome(scope, admission),
      });
    },
  });
