import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { inputs, outputs } from "../model/dto";

const input = inputs["rex-enroll"];
const output = outputs.enroll;
export const enroll = oc.input(standard(input)).output(standard(output));
