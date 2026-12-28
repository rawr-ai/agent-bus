import { account } from "./account";
import { authorize } from "./authorize";
import { delivery, prepare, sample, subscribe } from "./events";
import { granted } from "./granted";
import { prepareTool } from "./tool";
export const contract = {
  account,
  authorize,
  granted,
  prepareTool,
  prepare,
  subscribe,
  delivery,
  sample,
};
