import { coordinationResource } from "@agent-bus/coordination/runtime";
import type { SwitchHandler } from "@agent-bus/native/contract";
import { nativeResource } from "@agent-bus/native/runtime";
import type { Ledger } from "@agent-bus/store/contract";
import { storeResource } from "@agent-bus/store/runtime";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { defineService, resourceDep, type ServiceConstructorInput } from "@habitat-ai/sdk/service";
import { TelemetryRuntimeResource } from "@habitat-ai/sdk/telemetry";
import { os } from "@orpc/server";
import { Type } from "typebox";
import type {
  makeMailboxAccess,
  Ownership,
  orientationReader,
  StandingPolicy,
} from "./model/policy";
import type { OrientationStore } from "./model/policy/orientation-store";
import type { makeQueryExecution } from "./model/policy/query-execution.ts";
import type { makeWriterWake } from "./modules/wake/model/policy";

const invocation = Type.Object(
  {
    actor: Type.Union([
      Type.Literal("interactive"),
      Type.Literal("reconcile"),
      Type.Literal("peer"),
      Type.Literal("switch"),
    ]),
  },
  { additionalProperties: false }
);

const writer = {
  invocation: RuntimeSchema.fromTypeBox(invocation),
  deps: {
    telemetry: resourceDep(TelemetryRuntimeResource),
    coordination: resourceDep(coordinationResource),
    native: resourceDep(nativeResource),
    store: resourceDep(storeResource),
  },
};

export const definition = defineService({ id: "bus", ...writer });
export const pairedDefinition = defineService({ id: "bus.paired", ...writer });
export const reconcileDefinition = defineService({ id: "bus.reconcile", ...writer });
export const switchDefinition = defineService({ id: "bus.switch", ...writer });

type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: ServiceConstructorInput<typeof definition>["deps"];
  readonly scope: {
    readonly ledger: Ledger["Service"];
    readonly orientation: OrientationStore;
    readonly ownership: Ownership;
    readonly standing: StandingPolicy;
    readonly mailbox: ReturnType<typeof makeMailboxAccess>["mailbox"];
    readonly switchHome?: SwitchHandler | undefined;
    readonly wake: ReturnType<typeof makeWriterWake>;
    readonly timedOrient: ReturnType<typeof orientationReader>;
    readonly queries: ReturnType<typeof makeQueryExecution>;
  };
  readonly config: Empty;
  readonly invocation: Type.Static<typeof invocation>;
  readonly provided: { readonly orientation?: OrientationStore };
};

export const base = os.$context<Context>();
