import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Native } from "./contract.ts";

export const nativeResource = defineRuntimeResource<"bus.native", Native>({
  id: "bus.native",
  title: "Native host",
  purpose: "Locate writer origins, open Codex queues on demand and share the daemon borrower",
});
