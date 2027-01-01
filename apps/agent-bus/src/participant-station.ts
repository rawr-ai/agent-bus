import { dirname } from "node:path";
import { BUILD, RELEASE } from "@agent-bus/protocol/version";
import { StationVisit, VisitReport } from "@agent-bus/protocol/wake";
import { defineApp, defineEntrypoint, defineProcessCatalog, startApp } from "@habitat-ai/sdk/app";
import { createMcpHarness } from "@habitat-ai/sdk/runtime/harnesses/mcp";
import { defineRuntimeProfile } from "@habitat-ai/sdk/runtime/profiles";
import type { TelemetryResource } from "@habitat-ai/sdk/telemetry";
import { Deferred, Effect, type Scope } from "effect";
import { McpProtocol } from "effect/ai";
import { participantMcp } from "../../../plugins/server/mcp/bus/src/participant.ts";
import { type TraceDestination, telemetry, telemetryProvider } from "../runtime/otlp";
import { inputBytes, stationLink } from "./station-link";
import { type StationLink, stationExchange } from "./station-transport";

export type { StationLink } from "./station-transport";

// Verification and serving require the same authenticated tool catalogue.
const prepareStation = Effect.fnUntraced(function* (
  link: StationLink,
  observe?: (resource: TelemetryResource) => void
) {
  const exchange = yield* Effect.try(() => stationExchange(link));
  const { client, tools } = yield* stationLink(exchange);
  const stopping = Deferred.makeUnsafe<void>();
  const project = (ordinary: boolean) =>
    Effect.try(() => participantMcp(client, tools, Deferred.await(stopping), ordinary, observe));
  return { project, stopping };
});

// Verification requires the requested capability without starting a listener or driver.
export const checkStation = (link: StationLink, ordinaryCodex = false) =>
  prepareStation(link).pipe(
    Effect.flatMap(({ project }) => project(ordinaryCodex)),
    Effect.flatMap(({ codex }) =>
      ordinaryCodex && !codex
        ? Effect.fail(
            new Error("The authority must offer Codex on both bus_join and bus_takeover.")
          )
        : Effect.void
    ),
    Effect.scoped
  );

// Acquire the private link first. Shut down the whole loopback listener before
// closing the transport, including when startup is interrupted.
export const startStation = Effect.fnUntraced(function* <Home extends object>(
  port: number,
  link: StationLink,
  onListening?: (endpoint: URL) => void,
  open?: Effect.Effect<Home, unknown, Scope.Scope>,
  observation?: {
    readonly destination: Effect.Effect<TraceDestination | undefined>;
    readonly observe: (resource: TelemetryResource) => void;
  }
) {
  const { project, stopping } = yield* prepareStation(link, observation?.observe);
  const requested = yield* project(open !== undefined);
  // Open the journal only after authenticating the authority. A missing
  // local capability must narrow the catalogue before the listener opens.
  const home =
    open && requested.codex ? yield* open.pipe(Effect.orElseSucceed(() => undefined)) : undefined;
  const { instructions, plugin } = requested.codex && !home ? yield* project(false) : requested;
  const destination = observation ? yield* observation.destination : undefined;
  const app = defineApp({ id: "agent-bus", plugins: [plugin] });
  const { station } = defineProcessCatalog({
    station: {
      id: "station",
      roles: ["server"],
      pluginIdentities: [{ pluginId: plugin.id }],
    },
  });
  const entrypoint = defineEntrypoint({
    id: "participant-station",
    app,
    process: station,
    profile: defineRuntimeProfile({
      id: "station",
      harnesses: ["mcp"],
      configSources: [{ kind: "memory" }],
      providers: [telemetryProvider()],
    }),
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
    instructions,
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
        sources: {
          appRoot: dirname(import.meta.dir),
          memory: {
            telemetry: telemetry(
              "station",
              destination ?? {},
              ["Station.visit", "Codex.listQueue", "station.forward", "station.delivery"],
              {
                "station.failure": ["exchange", "response", "tool"],
                "station.delivery": ["unavailable", "restored", "manual"],
                "station.action": StationVisit.fields.action.literals,
                "station.outcome": VisitReport.fields.outcome.literals,
              }
            ),
          },
        },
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
  return home;
});
