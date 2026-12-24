import { standard } from "@habitat-ai/sdk/service/schema";
import { oc } from "@orpc/contract";
import { Actor, Empty } from "../model/dto";

export const authorize = oc
  .errors({ FORBIDDEN: { message: "Peer access denied." } })
  .input(standard(Empty))
  .output(standard(Actor));
