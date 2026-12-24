import { ActivityInput, ActivityResult } from "@agent-bus/protocol/commands";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(ActivityInput);
const output = wire(ActivityResult);
export const activity = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
