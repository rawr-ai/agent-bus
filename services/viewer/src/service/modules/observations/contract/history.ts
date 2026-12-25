import { HistoryInputSchema, HistoryObservationSchema } from "@agent-bus/viewer-contract";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { wire } from "../model/dto";

const input = wire(HistoryInputSchema);
const output = wire(HistoryObservationSchema);
export const history = oc.input(standard(input)).output(standard(output));
