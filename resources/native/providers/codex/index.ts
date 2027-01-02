import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Duration, Effect, Exit, Scope } from "effect";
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
import { appServerQueue, codexConnections, ordinaryConnections } from "./connections.ts";
import { defaultCodex } from "./helper.ts";
import type { HelperAdmissions } from "./helper-admission.ts";
import { RESUME_GRACE, UNSUBSCRIBE_TIMEOUT } from "./limits.ts";
import { makeOriginFor } from "./origin";
import { ordinaryStore } from "./switch-store.ts";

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

/** One ordinary station lifetime. Visits use their own queue scopes. Close
 * admission and drain the borrower before relinquishing the original journal. */
export const openOrdinaryNative = Effect.fn("Codex.openOrdinaryNative")(function* (
  busDir: string,
  installation: string
) {
  const root = join(busDir, "codex-ordinary");
  const refused = new CodexError({ method: "admission", message: "Ordinary Codex unavailable" });
  const selected = () => {
    try {
      const configured = process.env.CODEX_HOME;
      return (
        (configured === undefined ||
          (isAbsolute(configured) &&
            realpathSync.native(configured) === realpathSync.native(join(homedir(), ".codex")))) &&
        !lstatSync(join(busDir, "codex-switch", "enrolled"), { throwIfNoEntry: false }) &&
        !lstatSync(join(busDir, "codex-desktops", "enrolled"), { throwIfNoEntry: false })
      );
    } catch {
      return false;
    }
  };
  yield* Effect.try({
    try: () => {
      if (process.platform !== "darwin" || !selected()) throw refused;
      // Resolve the same frozen source or release payload used by the queue and daemon.
      const helper = defaultCodex();
      if (!lstatSync(helper).isFile()) throw refused;
      accessSync(helper, constants.X_OK);
      if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 });
    },
    catch: () => refused,
  });
  const journal = Scope.makeUnsafe();
  const loads = Scope.makeUnsafe();
  const closeJournal = Scope.close(journal, Exit.void);
  return yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const original = yield* Scope.provide(ordinaryStore(root, installation), journal);
      const store = {
        ...original,
        current: (home: string) => selected() && original.current(home),
      };
      const native = ordinaryConnections(store, undefined, loads);
      if (!native.admission || native.admission.isClosed()) return yield* refused;
      return { store, native };
    }).pipe(Effect.onError(() => closeJournal)),
    ({ native: { admission } }) =>
      Effect.gen(function* () {
        // A cancelled visitor can leave a sent resume on the provider scope.
        // Let it hand back a late load before forcing the connection closed.
        if (admission) {
          yield* admission.close;
          yield* Effect.timeoutOption(
            admission.drained,
            Duration.sum(RESUME_GRACE, UNSUBSCRIBE_TIMEOUT)
          );
        }
      }).pipe(Effect.ensuring(releaseHome(loads, admission)), Effect.ensuring(closeJournal))
  );
});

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
                  // A fixed queue can be replaced after its admission has retired.
                  for (const prior of queues) if (prior.isDrained()) queues.delete(prior);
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
