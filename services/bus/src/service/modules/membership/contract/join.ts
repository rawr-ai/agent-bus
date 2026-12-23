import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  CurrentJoined,
  JoinInput,
} from "../../../../../../../src/participant-operations-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(JoinInput);
const output = wire(CurrentJoined);
export const join = oc.input(standard(input)).output(standard(output));
