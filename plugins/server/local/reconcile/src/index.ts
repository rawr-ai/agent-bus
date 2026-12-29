import { reconcileService } from "@agent-bus/bus/client";
import { storeChanges } from "@agent-bus/store/runtime";
import { defineServerLocalPlugin, useService } from "@habitat-ai/sdk/plugins/server/local";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { isDefinedError } from "@orpc/client";
import { Effect, Queue, Stream } from "effect";

const feed = requireResource({ resource: storeChanges, reason: "Listen for ledger changes" });

export const reconcile = defineServerLocalPlugin({
  capability: "reconcile",
  services: { bus: useService(reconcileService) },
  resourceRequirements: [feed],
  subscribe: ({ resources }) =>
    Effect.gen(function* () {
      const signals = yield* Stream.toQueue(resources.get(feed), {
        capacity: 1,
        strategy: "sliding",
      });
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
          isDefinedError(error) && error.code === "LEDGER_ERROR"
            ? Effect.fail(error)
            : Effect.die(error)
        )
      ),
});
