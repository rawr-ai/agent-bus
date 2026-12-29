import { switchService } from "@agent-bus/bus/client";
import { SwitchRequest, SwitchResult } from "@agent-bus/protocol/switch";
import { wire } from "@agent-bus/protocol/wire";
import {
  defineServerApiPlugin,
  type ServerPluginContext,
  useService,
} from "@habitat-ai/sdk/plugins/server";
import { standard } from "@habitat-ai/sdk/service/schema";
import { os } from "@orpc/server";
import { Effect, Exit } from "effect";

const services = { bus: useService(switchService) };
const switchHome = os
  .$context<ServerPluginContext<typeof services>>()
  .input(standard(wire(SwitchRequest)))
  .output(standard(wire(SwitchResult)))
  .handler(async ({ context, input }) => {
    const client = context.clients.bus.withInvocation({ invocation: { actor: "switch" } });
    const result = await Effect.runPromiseExitWith(context["effect/context"])(
      client.wake.switchHome(input)
    );
    if (Exit.isSuccess(result)) return result.value;
    throw new Error("Local switch control unavailable.");
  });

export const switchApi = defineServerApiPlugin.factory()({
  capability: "switch",
  routeBase: "/",
  services,
  api: () => ({ switch: switchHome }),
})();
