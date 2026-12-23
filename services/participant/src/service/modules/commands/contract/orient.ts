import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { OrientationResult } from "../../../../../../../src/orientation-model.ts";
import { wire } from "../../../../../../../src/service-wire.ts";
import { inputs } from "../model/dto";

const input = inputs.orient;
const output = wire(OrientationResult);
export const orient = oc.input(standard(input)).output(standard(output));
