import { databaseResource, filesResource } from "@agent-bus/installation-files/runtime";
import { rexResource } from "@agent-bus/native/runtime";
import { installationHistory } from "@agent-bus/store/runtime";
import { defineService, resourceDep, type ServiceConstructorInput } from "@habitat-ai/sdk/service";

import { os } from "@orpc/server";
import type { RexDirectory } from "./model/ports";

export const definition = defineService({
  id: "installation",
  deps: {
    files: resourceDep(filesResource),
    history: resourceDep(installationHistory),
    database: resourceDep(databaseResource),
    rex: resourceDep(rexResource),
  },
});

type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: ServiceConstructorInput<typeof definition>["deps"];
  readonly scope: Empty;
  readonly config: Empty;
  readonly invocation: Empty;
  readonly provided: { readonly links?: RexDirectory };
};

export const base = os.$context<Context>();
