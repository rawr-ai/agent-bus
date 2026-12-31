import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";

import { retirement } from "./retire.js";

// Retirement reports the local queue operation only. It gives no execution or read credit.
const outcome = Type.Union([
  Type.Object({ status: Type.Literal("idle") }, { additionalProperties: false }),
  ...retirement,
]);

export const dispatch = oc.output(standard(outcome));
