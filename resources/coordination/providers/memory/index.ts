import { storeResource } from "@agent-bus/store/runtime";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { Context, Effect, Stream } from "effect";
import { makeBus } from "../../../../src/Bus.ts";
import { Ledger } from "../../../../src/Ledger.ts";
import { makeQueryExecution } from "../../../../src/query-execution.ts";
import { coordinationResource } from "../../runtime.ts";

const store = requireResource({ resource: storeResource, reason: "Bind the writer to one ledger" });

export const memoryProvider = (draining: Effect.Effect<void>) =>
  defineRuntimeProvider({
    id: "bus.coordination.memory",
    title: "Process-local Bus writer",
    provides: coordinationResource,
    requires: [store],
    build: ({ resources }) => {
      const { installation, context } = resources.get(store);
      return providerFx.acquireRelease({
        acquire: Effect.gen(function* () {
          // End the notification source on shutdown. A read already handling a change
          // must finish its acknowledgement before the store can be released.
          const ledger = Context.get(context, Ledger);
          const changes = ledger.changes.pipe(Stream.interruptWhen(draining));
          const bus = yield* makeBus(installation).pipe(
            Effect.provideService(Ledger, Ledger.of({ ...ledger, changes }))
          );
          const queries = yield* makeQueryExecution;
          return { bus, queries, holds: new Map() };
        }).pipe(Effect.provide(context)),
        release: () => Effect.void,
      });
    },
  });
