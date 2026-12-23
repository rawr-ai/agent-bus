import { defineProcessCatalog } from "@habitat-ai/sdk/app";

export const harness = "viewer.http";
export const processes = defineProcessCatalog({
  viewer: {
    id: "viewer",
    roles: ["web", "server"],
    harness,
    pluginIdentities: [{ pluginId: "web.app.viewer" }, { pluginId: "server.internal.viewer" }],
  },
});
