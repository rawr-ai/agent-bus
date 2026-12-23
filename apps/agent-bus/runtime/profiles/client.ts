import { loopbackProvider } from "@agent-bus/upstream/providers/loopback";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { harness } from "../processes";

export const clientProfile = (port: number) =>
  defineRuntimeProfile({
    id: "client",
    harnesses: [harness],
    providers: [providerSelection({ provider: loopbackProvider(port) })],
  });
