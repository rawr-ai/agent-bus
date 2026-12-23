import { forwardingProvider } from "@agent-bus/forwarding/providers/loopback";
import { identityProvider } from "@agent-bus/identity/providers/clerk";
import { watchProvider } from "@agent-bus/watches/providers/sqlite";
import { defineRuntimeProfile, providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import type { PeerOptions } from "../../src/host";
import { harness, watch } from "../processes";

export const peerProfile = ({ busPort, expectedBusVersion, identity, events }: PeerOptions) =>
  defineRuntimeProfile({
    id: events ? "events" : "tools",
    harnesses: [harness],
    providers: [
      providerSelection({ provider: forwardingProvider({ busPort, expectedBusVersion }) }),
      providerSelection({ provider: identityProvider(identity, events ? [watch] : []) }),
      ...(events
        ? [
            providerSelection({
              provider: watchProvider({ eventsPath: events.eventsPath, resource: events.resource }),
            }),
          ]
        : []),
    ],
  });
