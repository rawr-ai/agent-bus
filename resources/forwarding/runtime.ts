import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Forwarding } from "./contract.ts";
export const forwardingResource = defineRuntimeResource<"bus.forwarding", Forwarding>({
  id: "bus.forwarding",
  title: "Private peer forwarding",
  purpose: "Forward hosted calls through the version-checked local Bus connection",
});
