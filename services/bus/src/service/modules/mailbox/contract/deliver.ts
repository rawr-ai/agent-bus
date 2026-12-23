import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";

const deliveryStatus = Type.Union(
  [Type.Literal("enqueued"), Type.Literal("idle"), Type.Literal("skipped")],
  { description: "Queue invoked, local mailbox empty, or delivery skipped." }
);

export const deliver = oc
  .input(
    standard(
      Type.Object(
        { address: Type.String({ description: "Address to reconcile for delivery." }) },
        { additionalProperties: false }
      )
    )
  )
  .output(standard(Type.Object({ status: deliveryStatus })));
