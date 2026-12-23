import { filesProvider } from "@agent-bus/installation-files/providers/files";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { harness } from "../processes";

export const installationProfile = (...args: Parameters<typeof filesProvider>) =>
  defineRuntimeProfile({
    id: "installation",
    harnesses: [harness],
    providers: [providerSelection({ provider: filesProvider(...args) })],
  });
export type { FirstUse } from "@agent-bus/installation-files/providers/files";
