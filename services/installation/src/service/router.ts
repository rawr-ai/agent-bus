import { impl } from "./impl";
import { router as binding } from "./modules/binding/router";

export const router = impl.router({ binding });
