import { oc } from "@orpc/contract";
import { contract as dispatch } from "./modules/dispatch/contract/index.js";
import { contract as homes } from "./modules/homes/contract/index.js";

/** Private service contract composed from its semantic modules. */
export const contract = oc.router({ dispatch: dispatch, homes: homes });

/** Private aggregate used to derive callable client types. */
export type Contract = typeof contract;
