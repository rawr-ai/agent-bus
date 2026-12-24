import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { SparqlInput, SparqlResult } from "../../../../../../../src/query-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(SparqlInput);
const output = wire(SparqlResult);
export const sparql = oc.errors(refusals.request).input(standard(input)).output(standard(output));
