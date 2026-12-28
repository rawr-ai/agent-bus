import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { inputs, outputs } from "../model/dto";

const input = inputs["rex-link"];
const output = outputs.link;
export const link = oc.input(standard(input)).output(standard(output));
