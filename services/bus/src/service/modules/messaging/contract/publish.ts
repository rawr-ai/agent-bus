import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  PublishInput,
  PublishResult,
} from "../../../../../../../src/participant-operations-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(PublishInput);
const output = wire(PublishResult);
export const publish = oc
  .errors(refusals.guardedWrite)
  .input(standard(input))
  .output(standard(output));
