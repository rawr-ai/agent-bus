import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { QueryEnvelope, SavedQueryInput } from "../../../../../../../src/query-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(SavedQueryInput);
const output = wire(QueryEnvelope);
export const run = oc.errors(refusals.ranked).input(standard(input)).output(standard(output));
