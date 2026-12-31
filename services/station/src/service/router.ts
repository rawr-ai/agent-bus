import { impl } from "./impl.js";
import { router as dispatch } from "./modules/dispatch/router.js";
import { router as homes } from "./modules/homes/router.js";

/** Completes the contract from already-authored module routers. */
export const router = impl.router({ dispatch: dispatch, homes: homes });
