import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { action } from "./retire.js";

export const outstanding = oc.output(
  standard(
    Type.Union([
      Type.Object({ status: Type.Literal("unresolved") }, { additionalProperties: false }),
      Type.Object(
        { status: Type.Literal("ok"), actions: Type.Array(action) },
        { additionalProperties: false }
      ),
    ])
  )
);
