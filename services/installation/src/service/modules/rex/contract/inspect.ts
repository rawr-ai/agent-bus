import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { inputs, outputs } from "../model/dto";

const input = inputs["rex-inspect"];
const output = outputs.inspect;
export const inspect = oc.input(standard(input)).output(standard(output));
