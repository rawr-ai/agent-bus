import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { AttentionInput, AttentionResult } from "../../../../../../../src/mailbox-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(AttentionInput);
const output = wire(AttentionResult);
export const attention = oc.input(standard(input)).output(standard(output));
