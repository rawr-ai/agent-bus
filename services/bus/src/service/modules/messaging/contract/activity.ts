import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  ActivityInput,
  ActivityResult,
} from "../../../../../../../src/participant-operations-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(ActivityInput);
const output = wire(ActivityResult);
export const activity = oc.input(standard(input)).output(standard(output));
