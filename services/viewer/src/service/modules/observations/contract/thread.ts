import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  ThreadInputSchema,
  ThreadObservationSchema,
} from "../../../../../../../viewer/shared/public.ts";
import { wire } from "../model/dto";

const input = wire(ThreadInputSchema);
const output = wire(ThreadObservationSchema);
export const thread = oc.input(standard(input)).output(standard(output));
