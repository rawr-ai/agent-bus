import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Native, RexObserver } from "./contract.ts";

export const nativeResource = defineRuntimeResource<"bus.native", Native>({
  id: "bus.native",
  title: "Native host",
  purpose: "Locate writer origins, open Codex queues on demand and share the daemon borrower",
});

export const rexResource = defineRuntimeResource<"bus.native.rex", RexObserver>({
  id: "bus.native.rex",
  title: "Local Rex observer",
  purpose: "Verify an existing session on the enrolled Unix endpoint",
});
