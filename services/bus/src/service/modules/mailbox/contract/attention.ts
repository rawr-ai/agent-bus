import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { AttentionInput, AttentionResult } from "../../../../../../../src/mailbox-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(AttentionInput);
const output = wire(AttentionResult);
export const attention = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
