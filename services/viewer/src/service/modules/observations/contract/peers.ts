import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Type } from "typebox";
import { PeersObservationSchema } from "../../../../../../../viewer/shared/public.ts";
import { wire } from "../model/dto";

const input = Type.Object({}, { additionalProperties: false });
const output = wire(PeersObservationSchema);
export const peers = oc.input(standard(input)).output(standard(output));
