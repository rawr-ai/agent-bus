import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Exit, Scope } from "effect";
import {
  type CodexConnections,
  CodexError,
  type Native,
  type SwitchStore,
} from "../../contract.ts";
import { nativeResource } from "../../runtime.ts";
import { releaseHome } from "./admission.ts";
import { codexConnections } from "./connections.ts";
import { makeOriginFor } from "./origin";

export { switchStore } from "./switch-store";

export interface CodexOptions {
  readonly control?: { readonly store: SwitchStore } | "disabled";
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
        acquire: Effect.sync((): Native => {
          const { control, executable, ownerInstance } = options;
          const originFor = makeOriginFor();
          if (!control) return { ...connect(executable, scope, ownerInstance), originFor };
          const closed = Effect.fail(
            new CodexError({ method: "admission", message: "Switch control unavailable" })
          );
          const inactive: CodexConnections = {
            openQueue: closed,
            daemon: { borrow: () => closed },
          };
          if (control === "disabled") return { ...inactive, originFor };
          let current = () => inactive;
          return {
            ...inactive,
            originFor,
            currentCodex: () => current(),
            bindSwitch: (create) => {
              // Missing or damaged enrollment must leave manual service available.
              try {
                const writer = create(control.store);
                writer.control.attach((activity) =>
                  connect(executable, scope, ownerInstance, activity)
                );
                current = writer.control.current;
                return writer.handle;
              } catch {
                current = () => inactive;
                return undefined;
              }
            },
          };
        }).pipe(Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))),
        release: (native) =>
          Effect.suspend(() => {
            return releaseHome(scope, native.currentCodex?.().admission ?? native.admission);
          }),
      });
    },
  });
