import { impl } from "./impl";
import { router as mailbox } from "./modules/mailbox/router";
import { router as queries } from "./modules/queries/router";
import { router as wake } from "./modules/wake/router";

export const router = impl.router({ mailbox, queries, wake });
