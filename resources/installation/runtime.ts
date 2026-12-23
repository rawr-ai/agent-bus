import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { InstallationFiles } from "./contract.ts";
export const filesResource = defineRuntimeResource<"bus.installation", InstallationFiles>({
  id: "bus.installation",
  title: "Local installation",
  purpose: "Verify and publish exclusive installation records for the selected operator",
});
