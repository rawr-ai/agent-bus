import { impl } from "./impl";
import { router as mailbox } from "./modules/mailbox/router";
import { router as membership } from "./modules/membership/router";
import { router as messaging } from "./modules/messaging/router";
import { router as orientation } from "./modules/orientation/router";
import { router as queries } from "./modules/queries/router";
import { router as wake } from "./modules/wake/router";

export const router = impl.router({ membership, messaging, orientation, mailbox, queries, wake });
