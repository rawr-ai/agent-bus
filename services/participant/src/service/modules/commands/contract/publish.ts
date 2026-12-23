import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Sent } from "../../../../../../../src/client.ts";
import { wire } from "../../../../../../../src/service-wire.ts";
import { inputs } from "../model/dto";

const input = inputs.publish;
const output = wire(Sent);
export const publish = oc.input(standard(input)).output(standard(output));
