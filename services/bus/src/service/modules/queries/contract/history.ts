import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Messages } from "../../../../../../../src/participant-contract.ts";
import { HistoryInput } from "../../../../../../../src/query-contract.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(HistoryInput);
const output = wire(Messages);
export const history = oc.errors(refusals.ranked).input(standard(input)).output(standard(output));
