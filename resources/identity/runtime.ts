import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Identity } from "./contract.ts";
export const identityResource = defineRuntimeResource<"bus.identity", Identity>({
  id: "bus.identity",
  title: "Private peer identity",
  purpose: "Provide verified subjects, opaque identifiers and private grant reads",
});
