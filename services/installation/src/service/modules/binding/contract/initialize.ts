import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { inputs } from "../model/dto";

const input = inputs.initialize;
const output = Type.Literal(true);
export const initialize = oc.input(standard(input)).output(standard(output));
