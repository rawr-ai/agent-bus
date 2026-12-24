import { filesResource } from "@agent-bus/installation-files/runtime";
import { installationHistory } from "@agent-bus/store/runtime";
import { defineService, resourceDep, type ServiceConstructorInput } from "@habitat-ai/sdk/service";

export const definition = defineService({
  id: "installation",
  deps: { files: resourceDep(filesResource), history: resourceDep(installationHistory) },
});

type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: ServiceConstructorInput<typeof definition>["deps"];
  readonly scope: Empty;
  readonly config: Empty;
  readonly invocation: Empty;
  readonly provided: Empty;
};
