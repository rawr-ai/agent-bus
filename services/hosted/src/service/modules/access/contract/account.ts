import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Account, Empty } from "../model/dto";

export const account = oc
  .errors({ FORBIDDEN: { message: "Peer access denied." } })
  .input(standard(Empty))
  .output(standard(Account));
