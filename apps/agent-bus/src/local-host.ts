import { attachWakeEvidence } from "@agent-bus/store/providers/fluree";
import { storeResource } from "@agent-bus/store/runtime";
import type { NativeIntegrationHarness } from "@habitat-ai/sdk/runtime/harnesses";
import type { McpMountRecord } from "@habitat-ai/sdk/runtime/harnesses/mcp";
import { Context, Deferred, Effect, Layer } from "effect";
import { busMcp } from "../../../plugins/server/mcp/bus/src/index.ts";
import { Ledger } from "../../../src/Ledger.ts";
import { listener } from "../../../src/local-http.ts";
import { BUILD } from "../../../src/version.ts";
import type { WriterStore } from "../runtime/profiles/writer";

/** The installer and MCP share one guarded port. The stock MCP listener only serves /mcp. */
export function localHost(
  port: number,
  drain: Deferred.Deferred<void>,
  store?: WriterStore
): NativeIntegrationHarness<McpMountRecord> {
  return {
    id: "mcp",
    roles: ["server"],
    surfaces: ["server/mcp"],
    async mount({ processAccess, requiredResources, mountReadyPayloads, launchIdentity }) {
      const [record] = mountReadyPayloads;
      if (
        !requiredResources.ready ||
        !record ||
        mountReadyPayloads.length !== 1 ||
        record.harnessId !== "mcp" ||
        record.payload.kind !== "server/mcp" ||
        record.capability !== busMcp.capability ||
        record.instance !== busMcp.instance
      )
        throw new Error("Expected the local Agent Bus MCP plugin.");

      const controller = new AbortController();
      const ready = Promise.withResolvers<void>();
      let closed = false;
      const serving = record.payload.serve(
        (registrations) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* Layer.build(listener({ port, version: BUILD }, registrations));
              if (store?.[3]?.role === "serve") {
                const ledger = Context.get(processAccess.resource(storeResource).context, Ledger);
                // A stale socket after an abrupt exit must not take down the writer.
                // Keep the path intact and let the requester refuse unverified scans.
                yield* attachWakeEvidence(ledger, store[0], store[3]).pipe(
                  Effect.catch(() =>
                    Effect.logWarning(
                      "Private wake scan unavailable. Check the paired configuration and socket before restarting the writer."
                    )
                  )
                );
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
