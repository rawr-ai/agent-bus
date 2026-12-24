import { CheckWakeBindingRequest, WakeBindingCheck } from "@agent-bus/protocol/wake";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(CheckWakeBindingRequest);
const output = wire(WakeBindingCheck);
export const checkWakeBinding = oc
  .errors(refusals.owned)
  .input(standard(input))
  .output(standard(output));
