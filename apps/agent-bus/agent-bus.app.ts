import { participantTopic } from "@agent-bus/plugin-participant";
import { defineApp } from "@habitat-ai/sdk/app";

import { reconcile } from "../../plugins/server/local/reconcile/src/index.ts";
import { busMcp } from "../../plugins/server/mcp/bus/src/index.ts";

export const app = defineApp({ id: "agent-bus", plugins: [participantTopic, busMcp, reconcile] });
