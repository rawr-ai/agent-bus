import { defineEntrypoint, startApp } from "@habitat-ai/sdk/app";
import { app } from "./private-peer.app";
import { processes } from "./runtime/processes";
import { peerProfile } from "./runtime/profiles/peer";
import { hostConfig, loadPrivateConfig, watchOptions, writerVersion } from "./src/config";
import { authorizationDiagnostics, eventsProgram, prepareWatchTool } from "./src/events";
import { type PeerEvents, type PeerOptions, privateHost } from "./src/host";

export type { PeerEvents, PeerOptions } from "./src/host";
export async function servePeer(options: PeerOptions) {
  if (options.signal?.aborted) return;
  const process = options.events ? processes.events : processes.tools;
  const entrypoint = defineEntrypoint({
    id: "server",
    app,
    process,
    profile: peerProfile(options),
    identity: {
      app: app.id,
      process: process.id,
      entrypoint: "server",
      deployment: "private",
      source: "agent-bus",
    },
  });
  const { host, wait } = privateHost(options);
  const started = await startApp(entrypoint, {
    sources: { appRoot: import.meta.dir },
    integrations: [{ surface: "none", harness: host }],
    finalization: { policy: "waitForNativeStop", deadlineMs: 25000 },
  });
  try {
    await wait();
  } finally {
    await started.stop();
  }
  if (started.catalog().providers.some((provider) => provider.releaseStatus === "failed"))
    throw new Error("Private peer resource cleanup failed.");
}

export {
  decodeEventsKey,
  decodeServiceConfig,
  decodeSessionKey,
  initializeWatchAuthority,
} from "./src/config";
export { bindIdentity, type PeerInvocation } from "./src/identity";
export { authorizationDiagnostics, eventsProgram, hostConfig, prepareWatchTool };

type RunHost = (
  config: ReturnType<typeof hostConfig>,
  ...program: Parameters<PeerOptions["runHost"]>
) => Promise<void>;

export const runPrivatePeer = async (options: {
  readonly configFile: string;
  readonly runHost: RunHost;
  readonly signal?: AbortSignal;
}) => {
  try {
    const { config, identity, eventsKey } = loadPrivateConfig(options.configFile, options.signal);
    const selected = config.sources[config.binding];
    const events = config.events;
    const watch: PeerEvents | undefined =
      events === undefined || eventsKey === undefined
        ? undefined
        : {
            ...watchOptions(config, options.configFile),
            configure: ({ identity, wake, authority }) => ({
              prepareWatch: prepareWatchTool({ identity, wake, authority }),
              events: eventsProgram({
                identity,
                wake,
                authority,
                resource: config.resource,
                diagnostics: authorizationDiagnostics(config.requestDiagnostics),
                storage: {
                  path: events.storagePath,
                  maxBytes: events.maxBytes,
                  encryptionKey: eventsKey.toString("base64"),
                },
              }),
            }),
          };
    await servePeer({
      busPort: selected.port,
      expectedBusVersion: writerVersion(options.configFile, config),
      cwd: process.cwd(),
      identity,
      ...(watch ? { events: watch } : {}),
      runHost: (tools, lifecycle) => options.runHost(hostConfig(config), tools, lifecycle),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch {
    throw new Error("Private peer service could not start or complete.");
  }
};
