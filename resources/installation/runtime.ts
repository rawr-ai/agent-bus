import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { InstallationDatabase, InstallationFiles } from "./contract.ts";
export const filesResource = defineRuntimeResource<"bus.installation", InstallationFiles>({
  id: "bus.installation",
  title: "Local installation",
  purpose: "Read private installation records and publish them exclusively",
});

export const databaseResource = defineRuntimeResource<
  "bus.installation.database",
  InstallationDatabase
>({
  id: "bus.installation.database",
  title: "Local installation database",
  purpose: "Run private Rex link transactions on demand",
});
