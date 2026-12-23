import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Upstream } from "./contract.ts";

export const upstreamResource = defineRuntimeResource<"bus.upstream", Upstream>({
  id: "bus.upstream",
  title: "Participant connection",
  purpose: "Call this installation's loopback writer without opening its ledger",
});
