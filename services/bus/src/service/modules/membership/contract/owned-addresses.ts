import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  OwnedAddresses,
  OwnedInput,
} from "../../../../../../../src/participant-operations-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(OwnedInput);
const output = wire(OwnedAddresses);
export const ownedAddresses = oc.input(standard(input)).output(standard(output));
