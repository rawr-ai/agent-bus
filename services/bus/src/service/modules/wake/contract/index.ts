import { checkWakeBinding } from "./check-wake-binding";
import { observeWake } from "./observe-wake";
import { reconcile } from "./reconcile";
import { wake } from "./wake";

export const contract = { wake, observeWake, checkWakeBinding, reconcile };
