import { ReadInput, ReadResult } from "@agent-bus/protocol/mailbox";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(ReadInput);
const output = wire(ReadResult);
export const read = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
