import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { InstallationFiles } from "./contract.ts";
export const filesResource = defineRuntimeResource<"bus.installation", InstallationFiles>({
  id: "bus.installation",
  title: "Local installation",
  purpose: "Read private installation records and publish them exclusively",
});
