import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Native } from "./contract.ts";

export const nativeResource = defineRuntimeResource<"bus.native", Native>({
  id: "bus.native",
  title: "Native delivery",
  purpose: "Open Codex queues on demand and share the writer's daemon borrower",
});
