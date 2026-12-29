import { checkWakeBinding } from "./router/check-wake-binding";
import { observeWake } from "./router/observe-wake";
import { reconcile } from "./router/reconcile";
import { scan } from "./router/scan";
import { switchHome } from "./router/switch-home";
import { wake } from "./router/wake";

export const router = { wake, observeWake, checkWakeBinding, reconcile, scan, switchHome };
