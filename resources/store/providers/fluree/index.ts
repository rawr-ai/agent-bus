import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { Ledger } from "../../../../src/Ledger.ts";
import { QueryGateway } from "../../../../src/Query.ts";
import type { ServeBinding } from "../../../../src/serve-binding.ts";
import type { WakeScanHandler } from "../../contract.ts";
import { storeChanges, storeResource } from "../../runtime.ts";
import { attachRequester, listenForEvidence, type WakeEvidence } from "./wake-evidence.ts";

export { bindFluree } from "./adapter.ts";

const source = requireResource({
  resource: storeResource,
  reason: "Borrow the verified change feed",
});

export const changesProvider = defineRuntimeProvider({
  id: "bus.store.fluree.changes",
  title: "Writer change feed",
  provides: storeChanges,
  requires: [source],
  build: ({ resources }) =>
    providerFx.acquireRelease({
      acquire: Effect.sync(() => resources.get(source).ledger.changes),
      release: () => Effect.void,
    }),
});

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
            Effect.gen(function* () {
              yield* Effect.provide(verify, context);
              const ledger = Context.get(context, Ledger);
              const gateway = Context.get(context, QueryGateway);
              const store = { installation: binding.installation, ledger, gateway };
              if (!evidence) return store;
              // The requester shares one permit across calls. The server socket
              // instead lives only as long as the local listener's scope.
              if (evidence.role === "request") {
                return { ...store, ledger: yield* attachRequester(ledger, binding, evidence) };
              }
              return {
                ...store,
                listen: (scan: WakeScanHandler) =>
                  listenForEvidence(ledger, binding, evidence, scan),
              };
            })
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
