import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { home, request, unresolved } from "./settle.js";

export const inspect = oc
  .input(standard(home))
  .output(
    standard(
      Type.Union([
        unresolved,
        Type.Object({ status: Type.Literal("clear") }, { additionalProperties: false }),
        Type.Object({ status: Type.Literal("required"), request }, { additionalProperties: false }),
      ])
    )
  );
