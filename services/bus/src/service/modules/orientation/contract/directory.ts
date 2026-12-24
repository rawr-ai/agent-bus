import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { DirectoryUpdate, WriteResult } from "../../../../../../../src/orientation-model.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(DirectoryUpdate);
const output = wire(WriteResult);
export const directory = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
