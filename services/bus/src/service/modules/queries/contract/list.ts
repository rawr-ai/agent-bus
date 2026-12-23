import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { CatalogueResult } from "../../../../../../../src/query-contract.ts";
import { wire } from "../../../model/dto";

const output = wire(CatalogueResult);
export const list = oc.output(standard(output));
