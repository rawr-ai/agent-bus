import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  CheckWakeBindingRequest,
  WakeBindingCheck,
} from "../../../../../../../src/wake-observation.ts";
import { wire } from "../../../model/dto";

const input = wire(CheckWakeBindingRequest);
const output = wire(WakeBindingCheck);
export const checkWakeBinding = oc.input(standard(input)).output(standard(output));
