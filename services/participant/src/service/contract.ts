import { oc } from "@orpc/contract";
import { contract as commands } from "./modules/commands/contract";

export const contract = oc
  .errors({
    BUS_CALL: { message: "The loopback writer could not complete the request." },
  })
  .router({ commands });
export type Contract = typeof contract;
