import { oc } from "@orpc/contract";
import { contract as mailbox } from "./modules/mailbox/contract";
import { contract as membership } from "./modules/membership/contract";
import { contract as messaging } from "./modules/messaging/contract";
import { contract as orientation } from "./modules/orientation/contract";
import { contract as queries } from "./modules/queries/contract";
import { contract as wake } from "./modules/wake/contract";

export const contract = oc.router({ membership, messaging, orientation, mailbox, queries, wake });
export type Contract = typeof contract;
