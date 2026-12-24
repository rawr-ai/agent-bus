import { ReadResult, WaitInput } from "@agent-bus/protocol/mailbox";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(WaitInput);
const output = wire(ReadResult);
export const wait = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
