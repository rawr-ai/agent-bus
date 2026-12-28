import type { ServeBinding } from "@agent-bus/installation-files/contract";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { QueryGateway, StoreOpening, type WakeDispatch } from "../../contract.ts";
import { storeChanges, storeResource } from "../../runtime.ts";
import { attachRequester, listenForEvidence, type WakeEvidence } from "./wake-evidence.ts";

export { fluree } from "./adapter.ts";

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
      acquire: Effect.sync(() => resources.get(source).opening.changes),
      release: () => Effect.void,
    }),
});

/** The installation owner supplies an existing-only layer and its saved binding.
 * Keep the layer alive until Habitat releases the last borrower. */
export const flureeProvider = <E, F>([binding, existing, verify, evidence]: readonly [
  binding: ServeBinding,
  existing: Layer.Layer<StoreOpening | QueryGateway, E>,
  verify: Effect.Effect<void, F, StoreOpening | QueryGateway>,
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
              const opening = Context.get(context, StoreOpening);
              const gateway = Context.get(context, QueryGateway);
              const store = { installation: binding.installation, opening, gateway };
              if (!evidence) return store;
              // The requester shares one permit across calls. The server socket
              // instead lives only as long as the local listener's scope.
              if (evidence.role === "request") {
                const peer = yield* attachRequester(opening, binding, evidence);
                return { ...store, opening: { ...opening, ...peer } };
              }
              return {
                ...store,
                listen: (dispatch: WakeDispatch) =>
                  listenForEvidence(opening, binding, evidence, dispatch),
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

export { historyProvider, installationReader } from "./installation.ts";
