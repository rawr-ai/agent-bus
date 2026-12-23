import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Watches } from "./contract.ts";
export const watchesResource = defineRuntimeResource<"bus.watches", Watches>({
  id: "bus.watches",
  title: "Private peer watches",
  purpose: "Open existing private watch authority for the Events profile",
});
