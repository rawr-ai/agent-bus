import { installationTopic } from "@agent-bus/plugin-installation";
import { participantTopic } from "@agent-bus/plugin-participant";
import { defineProcessCatalog } from "@habitat-ai/sdk/app";

import { reconcile } from "../../../plugins/server/local/reconcile/src/index.ts";
import { busMcp } from "../../../plugins/server/mcp/bus/src/index.ts";

export const harness = "bun.argv";
export const processes = defineProcessCatalog({
  writer: {
    id: "writer",
    roles: ["server"],
    pluginIdentities: [{ pluginId: busMcp.id }, { pluginId: reconcile.id }],
  },
  installation: {
    id: "installation",
    roles: ["cli"],
    harness,
    pluginIdentities: [{ pluginId: installationTopic.id }],
  },
  client: {
    id: "client",
    roles: ["cli"],
    harness,
    pluginIdentities: [{ pluginId: participantTopic.id }],
  },
});
