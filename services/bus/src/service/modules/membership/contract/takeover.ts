import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  CurrentJoined,
  TakeoverInput,
} from "../../../../../../../src/participant-operations-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(TakeoverInput);
const output = wire(CurrentJoined);
export const takeover = oc.input(standard(input)).output(standard(output));
