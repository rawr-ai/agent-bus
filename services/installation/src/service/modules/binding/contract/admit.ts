import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { inputs } from "../model/dto";

const input = inputs.admit;
const output = Type.String();
export const admit = oc.input(standard(input)).output(standard(output));
