import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { ObserveWakeRequest, WakeObservation } from "../../../../../../../src/wake-observation.ts";
import { wire } from "../../../model/dto";

const input = wire(ObserveWakeRequest);
const output = wire(WakeObservation);
export const observeWake = oc.input(standard(input)).output(standard(output));
