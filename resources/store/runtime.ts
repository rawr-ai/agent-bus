import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Store } from "./contract.ts";

export const storeResource = defineRuntimeResource<"bus.store", Store>({
  id: "bus.store",
  title: "Bus store",
  purpose: "Keep the ledger and query gateway on the same verified history",
});
