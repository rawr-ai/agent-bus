import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { inputs } from "../model/dto";

const input = inputs.station;
const output = Type.String();
export const station = oc.input(standard(input)).output(standard(output));
