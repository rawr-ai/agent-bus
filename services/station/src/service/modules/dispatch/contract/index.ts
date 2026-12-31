import { dispatch } from "./dispatch.js";
import { outstanding } from "./outstanding.js";
import { retire } from "./retire.js";

/** Module contract composed from its semantic operation leaves. */
export const contract = {
  dispatch,
  outstanding,
  retire,
};
