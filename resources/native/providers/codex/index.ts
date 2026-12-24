import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Exit, Scope } from "effect";
import { codexConnections } from "../../../../src/codex.ts";
import type { CodexConnections } from "../../contract.ts";
import { nativeResource } from "../../runtime.ts";
import { originFor } from "./origin";

export const codexProvider = (
  codex: string | undefined,
  connect: (codex: string | undefined, scope: Scope.Scope) => CodexConnections = codexConnections
) =>
  defineRuntimeProvider({
    id: "bus.native.codex",
    title: "Codex queue and daemon",
    provides: nativeResource,
    requires: [],
    build: () => {
      const scope = Scope.makeUnsafe();
      return providerFx.acquireRelease({
        acquire: Effect.sync(() => ({ ...connect(codex, scope), originFor })).pipe(
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
        ),
        release: () => Scope.close(scope, Exit.void),
      });
    },
  });
