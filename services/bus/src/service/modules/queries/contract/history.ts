import { Messages } from "@agent-bus/protocol/participant";
import { HistoryInput } from "@agent-bus/protocol/query";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(HistoryInput);
const output = wire(Messages);
export const history = oc.errors(refusals.ranked).input(standard(input)).output(standard(output));
