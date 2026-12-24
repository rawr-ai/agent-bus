import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { WatchStore } from "./contract.ts";
export const watchesResource = defineRuntimeResource<"bus.watches", WatchStore>({
  id: "bus.watches",
  title: "Private peer watches",
  purpose: "Open existing private watch authority for the Events profile",
});
