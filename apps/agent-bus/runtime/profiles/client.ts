import { loopbackProvider } from "@agent-bus/upstream/providers/loopback";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import { harness } from "../../src/argv";

export const clientProfile = (port: number) =>
  defineRuntimeProfile({
    id: "client",
    harnesses: [harness],
    providers: [providerSelection({ provider: loopbackProvider(port) })],
  });
