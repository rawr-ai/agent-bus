import { WakeScan, WakeScanResult } from "@agent-bus/protocol/paired";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { refusals, wire } from "../../../model/dto";

const input = wire(WakeScan);
const output = wire(WakeScanResult);
export const scan = oc
  .errors({
    ...refusals.ledger,
    FORBIDDEN: { message: "Only the paired peer can request a wake scan." },
  })
  .input(standard(input))
  .output(standard(output));
