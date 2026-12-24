import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { refusals } from "../../../model/dto";

export const reconcile = oc
  .errors(refusals.reconcile)
  .input(standard(Type.Object({}, { additionalProperties: false })))
  .output(
    standard(
      Type.Object({
        scanned: Type.Literal(true, {
          description: "The peer scan finished. Individual wakes can still require retry.",
        }),
      })
    )
  );
