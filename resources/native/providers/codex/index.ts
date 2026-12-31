import { homedir } from "node:os";
import { join } from "node:path";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect, Exit, Scope } from "effect";
import {
  type CodexConnections,
  CodexError,
  type DesktopWakes,
  type HomeAdmission,
  type Native,
  type SwitchStore,
} from "../../contract.ts";
import { nativeResource } from "../../runtime.ts";
import { makeAdmission, releaseHome } from "./admission.ts";
import { appServerQueue, codexConnections } from "./connections.ts";
import type { HelperAdmissions } from "./helper-admission.ts";
import { makeOriginFor } from "./origin";

export { fixedInspection, ordinaryConnections } from "./connections.ts";
export { helperAdmissions } from "./helper-admission.ts";
export {
  checkDesktopRouteFiles,
  desktopStore,
  ordinaryStore,
  recoverDesktopStore,
  recoverOrdinaryStore,
  switchStore,
} from "./switch-store";

export interface CodexOptions {
  readonly control?: { readonly store: SwitchStore } | "disabled";
  readonly desktops?:
    | (Omit<DesktopWakes, "connect" | "ordinary"> & {
        readonly helpers?: HelperAdmissions;
      })
    | "disabled";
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
      const queues = new Set<HomeAdmission>();
      return providerFx.acquireRelease({
        acquire: Effect.sync((): Native => {
          const { control, desktops, executable, ownerInstance } = options;
          const originFor = makeOriginFor();
          const closed = Effect.fail(
            new CodexError({ method: "admission", message: "Codex admission unavailable" })
          );
          const inactive: CodexConnections = {
            openQueue: closed,
            daemon: { borrow: () => closed },
          };
          if (desktops) {
            // An existing daemon owner check or switch policy cannot be
            // silently replaced by permission to post to a Desktop queue.
            if (desktops === "disabled" || control || ownerInstance !== undefined)
              return { ...inactive, desktops: "disabled", originFor };
            const manager = join(homedir(), ".local/bin/codex-instance-manager");
            return {
              ...inactive,
              originFor,
              desktops: {
                ...desktops,
                ordinary: (instance) => {
                  const { defaultHome } = desktops.store;
                  const status =
                    instance === undefined
                      ? undefined
                      : {
                          instance,
                          executable: manager,
                          current: () => desktops.store.current(defaultHome),
                        };
                  const native = connect(executable, scope, {
                    defaultHome,
                    status,
                    helper: desktops.helpers?.(defaultHome, instance),
                  });
                  if (native.admission) queues.add(native.admission);
                  return native;
                },
                connect: (instanceId, home, activity) => {
                  const gate = makeAdmission(
                    {
                      ...activity,
                      current: () => desktops.current() && activity.current(),
                    },
                    desktops.helpers?.(home, instanceId)
                  );
                  queues.add(gate.admission);
                  return {
                    admission: gate.admission,
                    enrolled: true,
                    openQueue: appServerQueue(executable, home, undefined, gate, {
                      desktop: true,
                      instance: instanceId,
                      executable: manager,
                    }),
                  };
                },
              },
            };
          }
          if (!control) return { ...connect(executable, scope, ownerInstance), originFor };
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
          Effect.gen(function* () {
            for (const queue of queues) yield* queue.close;
            yield* releaseHome(scope, native.currentCodex?.().admission ?? native.admission);
            for (const queue of queues) yield* queue.drained;
          }),
      });
    },
  });
