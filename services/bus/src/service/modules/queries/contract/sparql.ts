import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { SparqlInput, SparqlResult } from "../../../../../../../src/query-contract.ts";
import { wire } from "../../../model/dto";

const input = wire(SparqlInput);
const output = wire(SparqlResult);
export const sparql = oc.input(standard(input)).output(standard(output));
