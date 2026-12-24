import { AckInput, AckResult } from "@agent-bus/protocol/mailbox";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(AckInput);
const output = wire(AckResult);
export const ack = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
