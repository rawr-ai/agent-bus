import { oc } from "@orpc/contract";
import { contract as mailbox } from "./modules/mailbox/contract";

export const contract = oc
  .errors({
    NOT_JOINED: { message: "The address has not joined." },
    NOT_OWNER: { message: "This session does not own the address." },
    INVALID_QUERY: { message: "The mailbox request was refused." },
    LEDGER_ERROR: { message: "The ledger could not complete the mailbox operation." },
    QUEUE_UNAVAILABLE: { message: "This invocation has no delivery queue." },
  })
  .router({ mailbox });
export type Contract = typeof contract;
