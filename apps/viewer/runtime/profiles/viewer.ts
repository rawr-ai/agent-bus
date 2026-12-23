import { type ConnectionOptions, loopbackProvider } from "@agent-bus/pages/providers/loopback";
import type { pagesResource } from "@agent-bus/pages/runtime";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import type { RuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { harness } from "../processes";

export type PagesProvider = RuntimeProvider<typeof pagesResource>;
export const viewerProfile = (
  options: ConnectionOptions,
  pages: PagesProvider = loopbackProvider(options)
) =>
  defineRuntimeProfile({
    id: "viewer",
    harnesses: [harness],
    providers: [providerSelection({ provider: pages })],
  });
