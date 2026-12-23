import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { BulletinUpdate, WriteResult } from "../../../../../../../src/orientation-model.ts";
import { wire } from "../../../model/dto";

const input = wire(BulletinUpdate);
const output = wire(WriteResult);
export const bulletin = oc.input(standard(input)).output(standard(output));
