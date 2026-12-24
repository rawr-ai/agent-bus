import { identityResource } from "@agent-bus/identity/runtime";
import { defineService, resourceDep, type ServiceConstructorInput } from "@habitat-ai/sdk/service";

export const definition = defineService({
  id: "hosted",
  deps: { identity: resourceDep(identityResource) },
});
type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: ServiceConstructorInput<typeof definition>["deps"];
  readonly scope: Empty;
  readonly config: Empty;
  readonly invocation: {
    readonly signal: AbortSignal;
    readonly identify: (() => Promise<string>) | undefined;
    readonly conversation: unknown;
  };
  readonly provided: Empty;
};
