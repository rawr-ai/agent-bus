import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Account, Allowed } from "../model/dto";

export const granted = oc.input(standard(Account)).output(standard(Allowed));
