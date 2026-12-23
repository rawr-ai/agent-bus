import { participantTopic } from "@agent-bus/plugin-participant";
import { defineApp } from "@habitat-ai/sdk/app";

export const app = defineApp({ id: "agent-bus", plugins: [participantTopic] });
