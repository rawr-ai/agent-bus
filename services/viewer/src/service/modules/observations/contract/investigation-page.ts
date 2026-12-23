import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import {
  InvestigationPageInputSchema,
  InvestigationPageSchema,
} from "../../../../../../../viewer/shared/public.ts";
import { identity, wire } from "../model/dto";

const input = wire(InvestigationPageInputSchema);
const output = wire(InvestigationPageSchema);
export const investigationPage = oc
  .errors({
    BAD_REQUEST: { message: "Not a pinned history reference" },
    BUS_ERROR: { message: "The bus answered this page with an error" },
    PAGE_REJECTED: { message: "Investigation page rejected" },
    IDENTITY_MISMATCH: { message: "Investigation identity mismatch", data: standard(identity) },
  })
  .input(standard(input))
  .output(standard(output));
