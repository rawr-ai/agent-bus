import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { OrientationResult, OrientRequest } from "../../../../../../../src/orientation-model.ts";
import { wire } from "../../../model/dto";

const input = wire(OrientRequest);
const output = wire(OrientationResult);
export const orient = oc.input(standard(input)).output(standard(output));
