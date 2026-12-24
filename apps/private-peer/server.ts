import { defineEntrypoint, startApp } from "@habitat-ai/sdk/app";
import { app } from "./private-peer.app";
import { processes } from "./runtime/processes";
import { peerProfile } from "./runtime/profiles/peer";
import { type PeerOptions, privateHost } from "./src/host";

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

export { authorizationDiagnostics, eventsProgram, prepareWatchTool } from "./src/events";
export { bindIdentity, type PeerInvocation } from "./src/identity";
