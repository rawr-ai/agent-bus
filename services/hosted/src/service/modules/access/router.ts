import { account } from "./router/account";
import { authorize } from "./router/authorize";
import { delivery, prepare, sample, subscribe } from "./router/events";
import { granted } from "./router/granted";
import { prepareTool } from "./router/tool";
export const router = {
  account,
  authorize,
  granted,
  prepareTool,
  prepare,
  subscribe,
  delivery,
  sample,
};
