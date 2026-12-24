import { ObserveWakeRequest, WakeObservation } from "@agent-bus/protocol/wake";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(ObserveWakeRequest);
const output = wire(WakeObservation);
export const observeWake = oc
  .errors(refusals.owned)
  .input(standard(input))
  .output(standard(output));
