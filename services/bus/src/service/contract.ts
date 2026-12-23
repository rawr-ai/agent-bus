import { oc } from "@orpc/contract";
import { contract as mailbox } from "./modules/mailbox/contract";
import { contract as wake } from "./modules/wake/contract";

export const contract = oc
  .errors({
    NOT_JOINED: { message: "The address has not joined." },
    NOT_OWNER: { message: "This session does not own the address." },
    INVALID_QUERY: { message: "The mailbox request was refused." },
    LEDGER_ERROR: { message: "The ledger could not complete the operation." },
    FORBIDDEN: { message: "Only the resident delivery loop can reconcile." },
  })
  .router({ mailbox, wake });
export type Contract = typeof contract;
