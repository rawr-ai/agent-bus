import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { AckInput, AckResult } from "../../../../../../../src/mailbox-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(AckInput);
const output = wire(AckResult);
export const ack = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
