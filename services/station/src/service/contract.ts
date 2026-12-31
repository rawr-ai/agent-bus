import { oc } from "@orpc/contract";
import { contract as dispatch } from "./modules/dispatch/contract/index.js";

/** Private service contract composed from its semantic modules. */
export const contract = oc.router({ dispatch: dispatch });

/** Private aggregate used to derive callable client types. */
export type Contract = typeof contract;
