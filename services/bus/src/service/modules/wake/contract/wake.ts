import { WakeInput, Woken } from "@agent-bus/protocol/commands";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(WakeInput);
const output = wire(Woken);
export const wake = oc.errors(refusals.wake).input(standard(input)).output(standard(output));
