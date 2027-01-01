import { StationVisit, VisitReport } from "@agent-bus/protocol/wake";
import { wire } from "@agent-bus/protocol/wire";
import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";

const input = wire(StationVisit);
const output = wire(VisitReport);
export const visit = oc.input(standard(input)).output(standard(output));
