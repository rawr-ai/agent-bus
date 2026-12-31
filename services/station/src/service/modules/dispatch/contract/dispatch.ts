import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";

// Retirement reports the local queue operation only. It gives no execution or read credit.
const outcome = Type.Union([
  Type.Object({ status: Type.Literal("idle") }, { additionalProperties: false }),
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
]);

export const dispatch = oc.output(standard(outcome));
