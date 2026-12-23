import { coordinationResource } from "@agent-bus/coordination/runtime";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { defineService, resourceDep, type ServiceConstructorInput } from "@habitat-ai/sdk/service";
import { Type } from "typebox";

const enqueueBatch = Type.Object({
  address: Type.String(),
  messageIds: Type.Array(Type.String()),
});

const invocation = Type.Object(
  { enqueue: Type.Optional(Type.Function([enqueueBatch], Type.Undefined())) },
  { additionalProperties: false }
);

export const definition = defineService({
  id: "bus",
  invocation: RuntimeSchema.fromTypeBox(invocation),
  deps: { coordination: resourceDep(coordinationResource) },
});

type Empty = Readonly<Record<PropertyKey, never>>;
export type Context = {
  readonly deps: ServiceConstructorInput<typeof definition>["deps"];
  readonly scope: Empty;
  readonly config: Empty;
  readonly invocation: Type.Static<typeof invocation>;
  readonly provided: Empty;
};
