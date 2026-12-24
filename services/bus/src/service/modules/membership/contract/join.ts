import { CurrentJoined, JoinInput } from "@agent-bus/protocol/commands";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(JoinInput);
const output = wire(CurrentJoined);
export const join = oc.errors(refusals.claim).input(standard(input)).output(standard(output));
