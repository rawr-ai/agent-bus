import { mailboxStores } from "@agent-bus/bus/client";
import { bindFluree } from "@agent-bus/store/providers/fluree";
import { makeRequestSummary } from "@agent-bus/store/providers/fluree/request-summary";
import { Effect } from "effect";

// The writer, installation checks and first use share the same bound adapter.
export const { installation: fluree, layerFluree } = bindFluree(mailboxStores);
export const { createOnce: createFlureeLedgerOnce, exists: flureeLedgerExists } = fluree;

/** One optional reporter runs for the writer scope, including startup and drain. */
export const observeRequests = (setting: unknown) =>
  Effect.gen(function* () {
    const summary = makeRequestSummary(setting);
    if (summary) yield* Effect.forkScoped(summary.report);
    return summary;
  });
