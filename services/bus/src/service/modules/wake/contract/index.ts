import { checkWakeBinding } from "./check-wake-binding";
import { observeWake } from "./observe-wake";
import { reconcile } from "./reconcile";
import { scan } from "./scan";
import { wake } from "./wake";

export const contract = { wake, observeWake, checkWakeBinding, reconcile, scan };
