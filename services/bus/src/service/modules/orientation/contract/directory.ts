import { DirectoryUpdate, WriteResult } from "@agent-bus/protocol/orientation";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(DirectoryUpdate);
const output = wire(WriteResult);
export const directory = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
