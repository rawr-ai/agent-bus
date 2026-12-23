import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Exit, Layer, Scope } from "effect";
import type { Ledger } from "../../../../src/Ledger.ts";
import type { QueryGateway } from "../../../../src/Query.ts";
import type { ServeBinding } from "../../../../src/serve-binding.ts";
import { storeResource } from "../../runtime.ts";

/** The installation owner supplies an existing-only layer and its saved binding.
 * Keep the layer alive until Habitat releases the last borrower. */
export const flureeProvider = <E, F>([binding, existing, verify]: readonly [
  binding: ServeBinding,
  existing: Layer.Layer<Ledger | QueryGateway, E>,
  verify: Effect.Effect<void, F, Ledger | QueryGateway>,
]) =>
  defineRuntimeProvider({
    id: "bus.store.fluree",
    title: "Bound Fluree ledger",
    provides: storeResource,
    requires: [],
    build: () => {
      const scope = Scope.makeUnsafe();
      return providerFx.acquireRelease({
        // Only existing-store reads may be interrupted. Until acquisition
        // succeeds we own the scope, including cleanup on cancellation.
        policy: { acquire: { interruptible: true } },
        acquire: Layer.buildWithScope(existing, scope).pipe(
          Effect.flatMap((context) =>
            verify.pipe(
              Effect.provide(context),
              Effect.as({ installation: binding.installation, context })
            )
          ),
          Effect.onError((cause) =>
            Scope.close(scope, Exit.failCause(cause)).pipe(
              Effect.catchCause(() => Effect.die(new Error("Writer resource cleanup failed.")))
            )
          )
        ),
        release: () => Scope.close(scope, Exit.void),
      });
    },
  });
