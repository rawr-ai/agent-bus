import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { BulletinUpdate, WriteResult } from "../../../../../../../src/orientation-model.ts";
import { refusals, wire } from "../../../model/dto";

const input = wire(BulletinUpdate);
const output = wire(WriteResult);
export const bulletin = oc.errors(refusals.owned).input(standard(input)).output(standard(output));
