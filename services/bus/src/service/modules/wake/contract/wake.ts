import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { WakeInput, Woken } from "../../../../../../../src/participant-operations-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(WakeInput);
const output = wire(Woken);
export const wake = oc.errors(refusals.wake).input(standard(input)).output(standard(output));
