import { admit } from "./router/admit";
import { attach } from "./router/attach";
import { initialize } from "./router/initialize";
import { verify } from "./router/verify";
export const router = { initialize, verify, attach, admit };
