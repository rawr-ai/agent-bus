import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Peers } from "../../../../../../../src/query-contract.ts";
import { wire } from "../../../model/dto";

const output = wire(Peers);
export const peers = oc.output(standard(output));
