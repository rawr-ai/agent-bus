import { pairedService } from "@agent-bus/bus/client";
import { WakeEnvelope, WakeScanResult } from "@agent-bus/protocol/paired";
import { wire } from "@agent-bus/protocol/wire";
import {
  defineServerApiPlugin,
  type ServerPluginContext,
  useService,
} from "@habitat-ai/sdk/plugins/server";
import { standard } from "@habitat-ai/sdk/service/schema";
import { os } from "@orpc/server";
import { Effect, Exit } from "effect";

const services = { bus: useService(pairedService) };
const scan = os
  .$context<ServerPluginContext<typeof services>>()
  .input(standard(wire(WakeEnvelope)))
  .output(standard(wire(WakeScanResult)))
  .handler(async ({ context, input, signal }) => {
    signal?.throwIfAborted();
    const { from, cut, address, topics, commit } = input;
    const peer = context.clients.bus.withInvocation({ invocation: { actor: "peer" } });
    // Forward cancellation to the read. The transport keeps its one slot
    // until the reader's finalizers have settled.
    const result = await Effect.runPromiseExitWith(context["effect/context"])(
      peer.wake.scan({ from, cut, address, topics, commit }, { signal })
    );
    if (Exit.isSuccess(result)) return result.value;
    throw new Error("Private wake scan unavailable.");
  });

/** Mounted exclusively behind the installation pair's signed Unix listener. */
export const pairedApi = defineServerApiPlugin.factory()({
  capability: "paired",
  routeBase: "/",
  services,
  api: () => ({ "wake-scan": scan }),
})();
