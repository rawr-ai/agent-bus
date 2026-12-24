import { CurrentJoined, TakeoverInput } from "@agent-bus/protocol/commands";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(TakeoverInput);
const output = wire(CurrentJoined);
export const takeover = oc.errors(refusals.claim).input(standard(input)).output(standard(output));
