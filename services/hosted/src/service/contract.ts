import { oc } from "@orpc/contract";
import { contract as access } from "./modules/access/contract";
export const contract = oc.router({ access });
export type Contract = typeof contract;
