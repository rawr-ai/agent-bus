import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  OwnedAddresses,
  OwnedInput,
} from "../../../../../../../src/participant-operations-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(OwnedInput);
const output = wire(OwnedAddresses);
export const ownedAddresses = oc
  .errors(refusals.request)
  .input(standard(input))
  .output(standard(output));
