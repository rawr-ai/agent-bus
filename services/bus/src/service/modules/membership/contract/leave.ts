import { LeaveInput, Left } from "@agent-bus/protocol/commands";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(LeaveInput);
const output = wire(Left);
export const leave = oc
  .errors(refusals.guardedWrite)
  .input(standard(input))
  .output(standard(output));
