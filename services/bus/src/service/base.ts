import { coordinationResource } from "@agent-bus/coordination/runtime";
import { nativeResource } from "@agent-bus/native/runtime";
import { storeResource } from "@agent-bus/store/runtime";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { defineService, resourceDep, type ServiceConstructorInput } from "@habitat-ai/sdk/service";
import { TelemetryRuntimeResource } from "@habitat-ai/sdk/telemetry";
import { Type } from "typebox";
import type { Bus } from "../../../../src/Bus.ts";
import type { Holds } from "../../../../src/codex.ts";
import type { makeQueryExecution } from "../../../../src/query-execution.ts";

import type { makeMailboxAccess, Ownership, StandingPolicy, WakeAccess } from "./model/policy";

const invocation = Type.Object(
  { actor: Type.Union([Type.Literal("interactive"), Type.Literal("reconcile")]) },
  { additionalProperties: false }
);

export const definition = defineService({
  id: "bus",
  invocation: RuntimeSchema.fromTypeBox(invocation),
  deps: {
    telemetry: resourceDep(TelemetryRuntimeResource),
    coordination: resourceDep(coordinationResource),
    native: resourceDep(nativeResource),
    store: resourceDep(storeResource),
  },
});

type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: ServiceConstructorInput<typeof definition>["deps"];
  readonly scope: {
    readonly ownership: Ownership;
    readonly standing: StandingPolicy;
    readonly mailbox: ReturnType<typeof makeMailboxAccess>["mailbox"];
    readonly wake: WakeAccess;
    readonly bus: Bus["Service"];
    readonly queries: ReturnType<typeof makeQueryExecution>;
    readonly holds: Holds;
  };
  readonly config: Empty;
  readonly invocation: Type.Static<typeof invocation>;
  readonly provided: Empty;
};
