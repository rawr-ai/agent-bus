import { pagesResource } from "@agent-bus/pages/runtime";
import { defineService, resourceDep, type ServiceConstructorInput } from "@habitat-ai/sdk/service";

export const definition = defineService({
  id: "viewer",
  deps: { pages: resourceDep(pagesResource) },
});

type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: ServiceConstructorInput<typeof definition>["deps"];
  readonly scope: Empty;
  readonly config: Empty;
  readonly invocation: Empty;
  readonly provided: Empty;
};
