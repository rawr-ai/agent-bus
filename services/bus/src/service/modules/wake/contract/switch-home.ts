import { SwitchRequest, SwitchResult } from "@agent-bus/protocol/switch";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { wire } from "../../../model/dto";

const input = wire(SwitchRequest);
const output = wire(SwitchResult);
export const switchHome = oc
  .errors({ FORBIDDEN: { message: "Only the local switch controller can change homes." } })
  .input(standard(input))
  .output(standard(output));
