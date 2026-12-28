import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { inputs, outputs } from "../model/dto";

const input = inputs["rex-retire"];
const output = outputs.retire;
export const retire = oc.input(standard(input)).output(standard(output));
