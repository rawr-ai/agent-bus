import { storeResource } from "@agent-bus/store/runtime";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { requireResource } from "@habitat-ai/sdk/runtime/resources";
import { Effect } from "effect";
import { makeBus } from "../../../../src/Bus.ts";
import { makeQueryExecution } from "../../../../src/query-execution.ts";
import { coordinationResource } from "../../runtime.ts";

const store = requireResource({ resource: storeResource, reason: "Bind the writer to one ledger" });

export const memoryProvider = defineRuntimeProvider({
  id: "bus.coordination.memory",
  title: "Process-local Bus writer",
  provides: coordinationResource,
  requires: [store],
  build: ({ resources }) => {
    const { installation, context } = resources.get(store);
    return providerFx.acquireRelease({
      acquire: Effect.gen(function* () {
        const bus = yield* makeBus(installation);
        const queries = yield* makeQueryExecution;
        return { bus, queries, holds: new Map() };
      }).pipe(Effect.provide(context)),
      release: () => Effect.void,
    });
  },
});
