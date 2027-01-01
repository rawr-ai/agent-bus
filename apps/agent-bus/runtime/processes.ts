import { installationTopic } from "@agent-bus/plugin-installation";
import { defineProcessCatalog } from "@habitat-ai/sdk/app";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { TelemetryRuntimeResource } from "@habitat-ai/sdk/telemetry";
import { pairedApi } from "../../../plugins/server/api/paired/src/index.ts";
import { stationApi } from "../../../plugins/server/api/station/src/index.ts";
import { switchApi } from "../../../plugins/server/api/switch/src/index.ts";

import { reconcile } from "../../../plugins/server/local/reconcile/src/index.ts";
import { busMcp } from "../../../plugins/server/mcp/bus/src/index.ts";

import { harness } from "../src/argv";

export { harness };
export const processes = defineProcessCatalog({
  writer: {
    id: "writer",
    roles: ["server"],
    resourceRequirements: [
      requireResource({ resource: TelemetryRuntimeResource, reason: "Trace writer operations" }),
    ],
    pluginIdentities: [
      { pluginId: busMcp.id },
      { pluginId: pairedApi.id },
      { pluginId: stationApi.id },
      { pluginId: switchApi.id },
      { pluginId: reconcile.id },
    ],
  },
  installation: {
    id: "installation",
    roles: ["cli"],
    harness,
    pluginIdentities: [{ pluginId: installationTopic.id }],
  },
});
