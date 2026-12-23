import { defineApp } from "@habitat-ai/sdk/app";
// Separate import root. The pinned host owns its OAuth routes, tools, skills and Events.
export const app = defineApp({ id: "private-peer", plugins: [] });
