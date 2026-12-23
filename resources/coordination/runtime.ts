import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Coordination } from "./contract.ts";

export const coordinationResource = defineRuntimeResource<"bus.coordination", Coordination>({
  id: "bus.coordination",
  title: "Bus coordination",
  purpose: "Serialize mailbox operations per address across the writer process",
});
