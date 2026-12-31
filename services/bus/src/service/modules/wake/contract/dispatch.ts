import { DispatchRequest, DispatchResult } from "@agent-bus/protocol/wake";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { wire } from "../../../model/dto";

const input = wire(DispatchRequest);
const output = wire(DispatchResult);
export const dispatch = oc
  .errors({ FORBIDDEN: { message: "A verified dispatch station is required." } })
  .input(standard(input))
  .output(standard(output));
