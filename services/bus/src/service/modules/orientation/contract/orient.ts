import { OrientationResult, OrientRequest } from "@agent-bus/protocol/orientation";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(OrientRequest);
const output = wire(OrientationResult);
export const orient = oc.errors(refusals.validate).input(standard(input)).output(standard(output));
