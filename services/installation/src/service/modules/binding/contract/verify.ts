import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { inputs } from "../model/dto";

const input = inputs.verify;
const output = Type.Union([Type.Literal("bound"), Type.Literal("reserved")]);
export const verify = oc.input(standard(input)).output(standard(output));
