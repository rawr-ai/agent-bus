import { impl } from "./impl";
import { router as observations } from "./modules/observations/router";

export const router = impl.router({ observations });
