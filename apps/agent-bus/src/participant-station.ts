import { dirname } from "node:path";
import { BUILD, RELEASE } from "@agent-bus/protocol/version";
import { defineApp, defineEntrypoint, defineProcessCatalog, startApp } from "@habitat-ai/sdk/app";
import { createMcpHarness } from "@habitat-ai/sdk/runtime/harnesses/mcp";
import { defineRuntimeProfile } from "@habitat-ai/sdk/runtime/profiles";
import { Deferred, Effect } from "effect";
import { McpProtocol } from "effect/ai";
import { participantMcp } from "../../../plugins/server/mcp/bus/src/participant.ts";
import { inputBytes, stationLink } from "./station-link";
import { type StationLink, stationExchange } from "./station-transport";

export type { StationLink } from "./station-transport";

// Verification and serving require the same authenticated tool catalogue.
const prepareStation = Effect.fnUntraced(function* (link: StationLink) {
  const exchange = yield* Effect.try(() => stationExchange(link));
  const { client, tools } = yield* stationLink(exchange);
  const stopping = Deferred.makeUnsafe<void>();
  const plugin = yield* Effect.try(() => participantMcp(client, tools, Deferred.await(stopping)));
  return { client, stopping, plugin };
});

export const checkStation = (link: StationLink) =>
  prepareStation(link).pipe(Effect.asVoid, Effect.scoped);

// Acquire the private link first. Shut down the whole loopback listener before
// closing the transport, including when startup is interrupted.
export const startStation = Effect.fnUntraced(function* (
  port: number,
  link: StationLink,
  onListening?: (endpoint: URL) => void
) {
  const { client, stopping, plugin } = yield* prepareStation(link);
  const app = defineApp({ id: "agent-bus", plugins: [plugin] });
  const { station } = defineProcessCatalog({
    station: { id: "station", roles: ["server"], pluginIdentities: [{ pluginId: plugin.id }] },
  });
  const entrypoint = defineEntrypoint({
    id: "participant-station",
    app,
    process: station,
    profile: defineRuntimeProfile({ id: "station", harnesses: ["mcp"], providers: [] }),
    identity: {
      app: app.id,
      process: station.id,
      entrypoint: "participant-station",
      deployment: "local",
      source: RELEASE,
    },
  });
  const harness = createMcpHarness({
    id: "mcp",
    name: "agent-bus",
    version: BUILD,
    instructions: client.instructions ?? "",
    protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
    transport: {
      kind: "http",
      hostname: "127.0.0.1",
      port,
      path: "/mcp",
      ...(port === 0 ? {} : { allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`] }),
      allowSessionTermination: true,
      maxRequestBodySize: inputBytes,
      admit: () => true,
      ...(onListening ? { onListening } : {}),
    },
  });
  const { pending } = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const owner = new AbortController();
      const pending = startApp(entrypoint, {
        signal: owner.signal,
        finalization: { policy: "waitForNativeStop", deadlineMs: 5000 },
        sources: { appRoot: dirname(import.meta.dir) },
        integrations: [{ surface: "server/mcp", harness }],
      });
      return { owner, pending };
    }),
    ({ owner, pending }) =>
      Effect.promise(async () => {
        // The stock harness drains accepted HTTP calls before releasing its port.
        Deferred.doneUnsafe(stopping, Effect.void);
        owner.abort();
        const started = await pending.catch(() => undefined);
        await started?.stop();
      })
  );
  yield* Effect.tryPromise(() => pending);
});
