import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { Ledger } from "../../../../src/Ledger.ts";
import type { QueryGateway } from "../../../../src/Query.ts";
import type { ServeBinding } from "../../../../src/serve-binding.ts";
import { storeResource } from "../../runtime.ts";
import { attachWakeEvidence, type WakeEvidence } from "./wake-evidence.ts";

export { attachWakeEvidence };

/** The installation owner supplies an existing-only layer and its saved binding.
 * Keep the layer alive until Habitat releases the last borrower. */
export const flureeProvider = <E, F>([binding, existing, verify, evidence]: readonly [
  binding: ServeBinding,
  existing: Layer.Layer<Ledger | QueryGateway, E>,
  verify: Effect.Effect<void, F, Ledger | QueryGateway>,
  evidence?: WakeEvidence | undefined,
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
              Effect.flatMap(() =>
                evidence?.role === "request"
                  ? attachWakeEvidence(Context.get(context, Ledger), binding, evidence).pipe(
                      Scope.provide(scope),
                      Effect.map((ledger) => Context.add(context, Ledger, ledger))
                    )
                  : Effect.succeed(context)
              ),
              Effect.map((bound) => ({ installation: binding.installation, context: bound }))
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
