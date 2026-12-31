import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";

export const action = Type.Object(
  {
    address: Type.String({ minLength: 1 }),
    operation: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false }
);

export const retirement = [
  Type.Object({ status: Type.Literal("unresolved") }, { additionalProperties: false }),
  Type.Object(
    {
      status: Type.Literal("retired"),
      outcome: Type.Union([
        Type.Literal("unused"),
        Type.Literal("confirmed"),
        Type.Literal("unknown"),
      ]),
    },
    { additionalProperties: false }
  ),
] as const;

export const retire = oc.input(standard(action)).output(standard(Type.Union([...retirement])));
