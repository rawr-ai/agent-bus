import { impl } from "./impl";
import { router as mailbox } from "./modules/mailbox/router";

export const router = impl.router({ mailbox });
