import { defineEntrypoint, startApp } from "@habitat-ai/sdk/app";
import type {
  NativeIntegrationHarness,
  ServerMountRecord,
  WebMountRecord,
} from "@habitat-ai/sdk/runtime/harnesses";
import type { ViewerAssets } from "../../plugins/web/app/viewer/src/index.ts";
import { harness, processes } from "./runtime/processes";
import { type PagesProvider, viewerProfile } from "./runtime/profiles/viewer";
import { listen } from "./src/host";
import { viewerApp } from "./viewer.app";

export async function createViewer(options: {
  readonly port: number;
  readonly busPort: number;
  readonly assets: ViewerAssets;
  readonly timeoutMillis?: number;
  readonly pages?: PagesProvider;
}) {
  const app = viewerApp(options.assets);
  const process = processes.viewer;
  const entrypoint = defineEntrypoint({
    id: "web",
    app,
    process,
    profile: viewerProfile(options, options.pages),
    identity: {
      app: app.id,
      process: process.id,
      entrypoint: "web",
      deployment: "local",
      source: "agent-bus",
    },
  });
  let listener: ReturnType<typeof listen> | undefined;
  const host: NativeIntegrationHarness<ServerMountRecord | WebMountRecord> = {
    id: harness,
    roles: ["web", "server"],
    surfaces: ["web/app", "server/internal"],
    async mount({ mountReadyPayloads: records }) {
      const web = records.find((r) => r.payload.kind === "web/app")?.payload;
      const rpc = records.find((r) => r.payload.kind === "server/internal")?.payload;
      if (
        records.length !== 2 ||
        web?.kind !== "web/app" ||
        rpc?.kind !== "server/internal" ||
        rpc.routeBase !== "/rpc"
      )
        throw new Error("Unexpected viewer mount");
      const assets = new Map<string, (request: Request) => Promise<Response>>();
      for (const route of web.routes) {
        if (
          route.kind !== "web.effect" ||
          assets.has(route.path) ||
          !options.assets.has(route.path)
        )
          throw new Error("Invalid viewer asset");
        assets.set(route.path, route.handle);
      }
      if (assets.size !== options.assets.size) throw new Error("Missing viewer asset");
      listener = listen({ ...options, assets, rpc });
      return { stop: listener.close };
    },
  };
  const started = await startApp(entrypoint, {
    sources: { appRoot: import.meta.dir },
    integrations: [
      { surface: "web/app", harness: host },
      { surface: "server/internal", harness: host },
    ],
    finalization: { policy: "waitForNativeStop", deadlineMs: 25000 },
  });
  if (!listener) {
    await started.stop();
    throw new Error("Viewer listener was not started");
  }
  const { url, fetch, close } = listener;
  async function stop() {
    // Cancel intake before the runtime waits for in-flight calls to finish.
    try {
      await close();
    } finally {
      await started.stop();
    }
    if (started.catalog().providers.some((provider) => provider.releaseStatus === "failed"))
      throw new Error("Viewer resource cleanup failed.");
  }
  let stopped: Promise<void> | undefined;
  return { url, fetch, close: () => (stopped ??= stop()) };
}
