import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { LeaveInput, Left } from "../../../../../../../src/participant-operations-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(LeaveInput);
const output = wire(Left);
export const leave = oc.input(standard(input)).output(standard(output));
