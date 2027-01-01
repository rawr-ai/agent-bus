import { BUILD } from "@agent-bus/protocol/version";
import { pairedListener } from "@agent-bus/store/runtime";
import type {
  NativeIntegrationHarness,
  ServerMountRecord,
} from "@habitat-ai/sdk/runtime/harnesses";
import type { McpMountRecord } from "@habitat-ai/sdk/runtime/harnesses/mcp";
import { Context, Deferred, Effect, Layer, Scope } from "effect";
import { HttpServer } from "effect/http";
import { pairedApi } from "../../../plugins/server/api/paired/src/index.ts";
import { stationApi } from "../../../plugins/server/api/station/src/index.ts";
import { switchApi } from "../../../plugins/server/api/switch/src/index.ts";
import { busMcp, residentCaller, stationMcp } from "../../../plugins/server/mcp/bus/src/index.ts";
import { listener } from "./listener";
import { listenStation, type Station } from "./station";
import type { SwitchMount } from "./switch-socket";

/** The installer and MCP share one guarded port. The stock MCP listener only serves /mcp. */
export function localHost(
  port: number,
  drain: Deferred.Deferred<void>,
  mountSwitch?: SwitchMount,
  options: {
    readonly station?: Station | undefined;
    readonly onListening?: (url: URL) => void;
  } = {}
): NativeIntegrationHarness<McpMountRecord | ServerMountRecord> {
  return {
    id: "mcp",
    roles: ["server"],
    surfaces: ["server/mcp", "server/api"],
    async mount({ processAccess, requiredResources, mountReadyPayloads, launchIdentity }) {
      const record = mountReadyPayloads.find((r) => r.payload.kind === "server/mcp");
      const peer = mountReadyPayloads.find((r) => r.capability === pairedApi.capability);
      const station = mountReadyPayloads.find((r) => r.capability === stationApi.capability);
      const control = mountReadyPayloads.find((r) => r.capability === switchApi.capability);
      if (
        control &&
        (control.harnessId !== "mcp" ||
          control.instance !== switchApi.instance ||
          control.payload.kind !== "server/api" ||
          control.payload.routeBase !== "/")
      )
        throw new Error("Unexpected local switch plugin.");
      const switchHandler = control?.payload;
      if (mountSwitch && switchHandler?.kind !== "server/api")
        throw new Error("Missing local switch plugin.");
      if (
        !requiredResources.ready ||
        !record ||
        mountReadyPayloads.length !== (control ? 4 : 3) ||
        !station ||
        station.payload.kind !== "server/api" ||
        station.harnessId !== "mcp" ||
        station.instance !== stationApi.instance ||
        station.payload.routeBase !== "/" ||
        !peer ||
        peer.payload.kind !== "server/api" ||
        peer.harnessId !== "mcp" ||
        peer.capability !== pairedApi.capability ||
        peer.instance !== pairedApi.instance ||
        peer.payload.routeBase !== "/" ||
        record.harnessId !== "mcp" ||
        record.payload.kind !== "server/mcp" ||
        record.capability !== busMcp.capability ||
        record.instance !== busMcp.instance
      )
        throw new Error("Expected the local Agent Bus MCP and private peer plugins.");

      const api = peer.payload;
      const dispatchApi = station.payload;
      const controller = new AbortController();
      const ready = Promise.withResolvers<void>();
      let closed = false;
      const serving = record.payload.serve(
        (registrations) =>
          Effect.scoped(
            Effect.gen(function* () {
              // Bind the resident port first. Drain the two independent listeners
              // together so a second silent client cannot double the grace period.
              const listeners = yield* Scope.fork(yield* Effect.scope, "parallel");
              const local = yield* Layer.buildWithScope(
                listener({ port, version: BUILD }, registrations, residentCaller),
                yield* Scope.fork(listeners)
              );
              if (options.station)
                yield* listenStation(
                  {
                    ...options.station,
                    ...stationMcp(options.station.dispatch === true),
                    handle: async (request) => {
                      const result = await dispatchApi.handle(request);
                      return result.matched ? result.response : undefined;
                    },
                  },
                  registrations,
                  listeners
                );
              const listen = pairedListener(processAccess, async (request) => {
                const result = await api.handle(request);
                return result.matched ? result.response : undefined;
              });
              if (listen) {
                // A stale socket after an abrupt exit must not take down the writer.
                // Keep the path intact and let the requester refuse unverified scans.
                yield* listen.pipe(
                  Effect.catch(() =>
                    Effect.logWarning(
                      "Private wake scan unavailable. Check the paired configuration and socket before restarting the writer."
                    )
                  )
                );
              }
              if (mountSwitch && switchHandler?.kind === "server/api") {
                yield* mountSwitch(async (request) => {
                  const result = await switchHandler.handle(request);
                  return result.matched ? result.response : undefined;
                });
              }
              if (options.onListening) {
                const { address } = Context.get(local, HttpServer.HttpServer);
                if (address._tag === "UnixPathAddress") throw new Error("Expected a TCP listener.");
                options.onListening(new URL(`http://127.0.0.1:${address.port}/mcp`));
              }
              ready.resolve();
              return yield* Effect.never;
            })
          ),
        controller.signal
      );
      // The host itself owns an admission lease. Only its outer owner can stop the app.
      serving.then(
        () => {
          closed = true;
          ready.reject(new Error("MCP listener closed before admission."));
        },
        (cause) => {
          closed = true;
          ready.reject(cause);
        }
      );
      await ready.promise;
      const health = async (kind: "readiness" | "liveness") => ({
        launchIdentity,
        harnessId: "mcp",
        kind,
        status: closed || controller.signal.aborted ? ("failing" as const) : ("passing" as const),
        findings: [],
      });
      return {
        readiness: () => health("readiness"),
        liveness: () => health("liveness"),
        stop() {
          Deferred.doneUnsafe(drain, Effect.void);
          controller.abort();
          return serving;
        },
      };
    },
  };
}
