import { Peers } from "@agent-bus/protocol/query";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const output = wire(Peers);
export const peers = oc.errors(refusals.request).output(standard(output));
