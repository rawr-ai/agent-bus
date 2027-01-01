import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Stream } from "effect";
import type { InstallationHistory, Store } from "./contract.ts";

export const installationHistory = defineRuntimeResource<
  "bus.store.installation",
  InstallationHistory
>({
  id: "bus.store.installation",
  title: "Installation history",
  purpose: "Open the selected history and limit creation to explicit first use",
});

export const storeResource = defineRuntimeResource<"bus.store", Store>({
  id: "bus.store",
  title: "Bus store",
  purpose: "Keep the ledger and query gateway on the same verified history",
});

/** A local trigger borrows only the ready writer's change stream. */
export const storeChanges = defineRuntimeResource<"bus.store.changes", Stream.Stream<void>>({
  id: "bus.store.changes",
  title: "Store changes",
  purpose: "Signal the reconciliation driver when the verified ledger changes",
});
