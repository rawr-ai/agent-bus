import { CatalogueResult } from "@agent-bus/protocol/query";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const output = wire(CatalogueResult);
export const list = oc.errors(refusals.ledger).output(standard(output));
