import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { inputs } from "../model/dto";

const input = inputs.attach;
const output = Type.Literal(true);
export const attach = oc.input(standard(input)).output(standard(output));
