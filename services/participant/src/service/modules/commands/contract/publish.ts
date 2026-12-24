import { wire } from "@agent-bus/protocol/wire";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Sent } from "../../../../../../../src/client.ts";
import { inputs } from "../model/dto";

const input = inputs.publish;
const output = wire(Sent);
export const publish = oc.input(standard(input)).output(standard(output));
