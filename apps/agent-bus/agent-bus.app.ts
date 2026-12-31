import { installationTopic } from "@agent-bus/plugin-installation";
import { participantTopic } from "@agent-bus/plugin-participant";
import { defineApp } from "@habitat-ai/sdk/app";
import { pairedApi } from "../../plugins/server/api/paired/src/index.ts";
import { stationApi } from "../../plugins/server/api/station/src/index.ts";
import { switchApi } from "../../plugins/server/api/switch/src/index.ts";

import { reconcile } from "../../plugins/server/local/reconcile/src/index.ts";
import { busMcp } from "../../plugins/server/mcp/bus/src/index.ts";

export const app = defineApp({
  id: "agent-bus",
  plugins: [
    installationTopic,
    participantTopic,
    busMcp,
    pairedApi,
    stationApi,
    switchApi,
    reconcile,
  ],
});
