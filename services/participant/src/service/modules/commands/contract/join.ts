import { Joined } from "@agent-bus/protocol/commands";
import { wire } from "@agent-bus/protocol/wire";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { inputs } from "../model/dto";

const input = inputs.join;
const output = wire(Joined);
export const join = oc.input(standard(input)).output(standard(output));
