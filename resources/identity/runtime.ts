import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Identity } from "./contract.ts";
export const identityResource = defineRuntimeResource<"bus.identity", Identity>({
  id: "bus.identity",
  title: "Private peer identity",
  purpose: "Resolve each hosted invocation using fresh identity and grant checks",
});
