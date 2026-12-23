import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { AckInput, AckResult } from "../../../../../../../src/mailbox-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(AckInput);
const output = wire(AckResult);
export const ack = oc.input(standard(input)).output(standard(output));
