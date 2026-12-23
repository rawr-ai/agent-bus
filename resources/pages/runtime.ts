import { defineRuntimeResource } from "@habitat-ai/sdk/runtime/resources";
import type { Pages } from "./contract.ts";
export const pagesResource = defineRuntimeResource<"bus.pages", Pages>({
  id: "bus.pages",
  title: "Read-only saved-query pages",
  purpose: "Read fixed observations from the local writer without participant or ledger access",
});
