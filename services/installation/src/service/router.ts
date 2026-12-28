import { impl } from "./impl";
import { router as binding } from "./modules/binding/router";

import { router as rex } from "./modules/rex/router";

export const router = impl.router({ binding, rex });
