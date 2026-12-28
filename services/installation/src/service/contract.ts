import { oc } from "@orpc/contract";
import { contract as binding } from "./modules/binding/contract";

import { contract as rex } from "./modules/rex/contract";

export const contract = oc
  .errors({
    LedgerError: { message: "The installation's ledger could not be verified." },
    NoStore: { message: "No store is configured." },
    InstallationError: { message: "The local installation could not be verified." },
  })
  .router({ binding, rex });
export type Contract = typeof contract;
