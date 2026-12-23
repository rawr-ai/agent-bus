import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { DirectoryUpdate, WriteResult } from "../../../../../../../src/orientation-model.ts";
import { wire } from "../../../model/dto";

const input = wire(DirectoryUpdate);
const output = wire(WriteResult);
export const directory = oc.input(standard(input)).output(standard(output));
