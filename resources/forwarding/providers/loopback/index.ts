import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect } from "effect";
import { busPeer } from "./client.ts";

export { busPeer } from "./client.ts";
export { wakePort } from "./wake.ts";

import { forwardingResource } from "../../runtime.ts";

export const forwardingProvider = (options: Parameters<typeof busPeer>[0]) =>
  defineRuntimeProvider({
    id: "bus.forwarding.loopback",
    title: "Check the selected writer before each hosted call",
    provides: forwardingResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.tryPromise(() => busPeer(options)),
        release: (peer) => Effect.promise(() => peer.dispose()),
      }),
  });
