import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Joined } from "../../../../../../../src/participant-operations-contract.ts";
import { wire } from "../../../../../../../src/service-wire.ts";
import { inputs } from "../model/dto";

const input = inputs.join;
const output = wire(Joined);
export const join = oc.input(standard(input)).output(standard(output));
