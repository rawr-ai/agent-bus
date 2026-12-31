import { dispatchService } from "@agent-bus/bus/client";
import { DispatchRequest, DispatchResult } from "@agent-bus/protocol/wake";
import { wire } from "@agent-bus/protocol/wire";
import {
  defineServerApiPlugin,
  type ServerPluginContext,
  useService,
} from "@habitat-ai/sdk/plugins/server";
import { standard } from "@habitat-ai/sdk/service/schema";
import { os } from "@orpc/server";
import { Effect, Exit, Schema } from "effect";

const services = { bus: useService(dispatchService) };
// Only the authenticated socket constructs this envelope. Native queue
// contents, enrollment secrets and tool-supplied identities never enter it.
const envelope = Schema.Struct({
  installation: Schema.String.check(Schema.isUUID(4)),
  request: DispatchRequest,
});

const dispatch = os
  .$context<ServerPluginContext<typeof services>>()
  .input(standard(wire(envelope)))
  .output(standard(wire(DispatchResult)))
  .handler(async ({ context, input, signal }) => {
    signal?.throwIfAborted();
    const client = context.clients.bus.withInvocation({
      invocation: { actor: "dispatch", installation: input.installation },
    });
    const result = await Effect.runPromiseExitWith(context["effect/context"])(
      client.wake.dispatch(input.request, { signal })
    );
    if (Exit.isSuccess(result)) return result.value;
    throw new Error("Station dispatch unavailable.");
  });

export const stationApi = defineServerApiPlugin.factory()({
  capability: "station",
  routeBase: "/",
  services,
  api: () => ({ dispatch }),
})();
