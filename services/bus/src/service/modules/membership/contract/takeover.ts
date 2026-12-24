import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  CurrentJoined,
  TakeoverInput,
} from "../../../../../../../src/participant-operations-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(TakeoverInput);
const output = wire(CurrentJoined);
export const takeover = oc.errors(refusals.claim).input(standard(input)).output(standard(output));
