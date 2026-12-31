import { impl } from "./impl.js";
import { router as dispatch } from "./modules/dispatch/router.js";

/** Completes the contract from already-authored module routers. */
export const router = impl.router({ dispatch: dispatch });
