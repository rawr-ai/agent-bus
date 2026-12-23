import { oc } from "@orpc/contract";
import { contract as observations } from "./modules/observations/contract";
export const failures = {
  OBSERVATION_CANCELLED: { message: "Observation cancelled" },
  UPSTREAM_UNAVAILABLE: { message: "Observation unavailable" },
  OBSERVATION_TIMEOUT: { message: "Observation timed out" },
};
export const contract = oc.errors(failures).router({ observations });
export type Contract = typeof contract;
