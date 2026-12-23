import { participantTopic } from "@agent-bus/plugin-participant";
import { defineProcessCatalog } from "@habitat-ai/sdk/app";

export const harness = "bun.argv";
export const processes = defineProcessCatalog({
  client: {
    id: "client",
    roles: ["cli"],
    harness,
    pluginIdentities: [{ pluginId: participantTopic.id }],
  },
});
