import { checkWakeBinding } from "./router/check-wake-binding";
import { observeWake } from "./router/observe-wake";
import { reconcile } from "./router/reconcile";
import { wake } from "./router/wake";

export const router = { wake, observeWake, checkWakeBinding, reconcile };
