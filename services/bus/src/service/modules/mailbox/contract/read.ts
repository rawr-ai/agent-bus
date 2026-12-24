import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { ReadInput, ReadResult } from "../../../../../../../src/mailbox-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(ReadInput);
const output = wire(ReadResult);
export const read = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
