import { OrientationResult } from "@agent-bus/protocol/orientation";
import { wire } from "@agent-bus/protocol/wire";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { inputs } from "../model/dto";

const input = inputs.orient;
const output = wire(OrientationResult);
export const orient = oc.input(standard(input)).output(standard(output));
