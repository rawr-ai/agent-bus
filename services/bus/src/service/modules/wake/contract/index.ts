import { checkWakeBinding } from "./check-wake-binding";
import { dispatch } from "./dispatch";
import { observeWake } from "./observe-wake";
import { reconcile } from "./reconcile";
import { scan } from "./scan";
import { switchHome } from "./switch-home";
import { wake } from "./wake";

export const contract = {
  wake,
  observeWake,
  checkWakeBinding,
  dispatch,
  reconcile,
  scan,
  switchHome,
};
