import { impl } from "./impl";
import { router as access } from "./modules/access/router";
export const router = impl.router({ access });
