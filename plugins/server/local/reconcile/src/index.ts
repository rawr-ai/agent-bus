import { busService } from "@agent-bus/bus/client";
import { storeResource } from "@agent-bus/store/runtime";
import { defineServerLocalPlugin, useService } from "@habitat-ai/sdk/plugins/server/local";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { Context, Effect, Queue, Stream } from "effect";
import { Ledger } from "../../../../../src/Ledger.ts";

const store = requireResource({ resource: storeResource, reason: "Listen for ledger changes" });

export const reconcile = defineServerLocalPlugin({
  capability: "reconcile",
  services: { bus: useService(busService) },
  resourceRequirements: [store],
  subscribe: ({ resources }) =>
    Effect.gen(function* () {
      const { changes } = Context.get(resources.get(store).context, Ledger);
      const signals = yield* Stream.toQueue(changes, { capacity: 1, strategy: "sliding" });
      // The initial tick establishes the subscription. Habitat runs the first pass itself.
      yield* Queue.take(signals);
      return signals;
    }),
  run: ({ clients }) =>
    clients.bus
      .withInvocation({ invocation: { actor: "reconcile" } })
      .wake.reconcile({})
      .pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          "defined" in error && error.defined && "code" in error && error.code === "LEDGER_ERROR"
            ? Effect.fail(error)
            : Effect.die(error)
        )
      ),
});
