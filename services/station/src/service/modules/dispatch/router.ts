import { dispatch } from "./router/dispatch.js";
import { outstanding } from "./router/outstanding.js";
import { retire } from "./router/retire.js";
import { visit } from "./router/visit.js";

/** Composes completed operations into the module router face. */
export const router = {
  dispatch,
  outstanding,
  retire,
  visit,
};
