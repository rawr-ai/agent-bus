import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Peers } from "../../../../../../../src/query-contract.ts";
import { wire } from "../../../../../../../src/service-wire.ts";
import { inputs } from "../model/dto";

const input = inputs.peers;
const output = wire(Peers);
export const peers = oc.input(standard(input)).output(standard(output));
