import { admit } from "./router/admit";
import { attach } from "./router/attach";
import { initialize } from "./router/initialize";
import { station } from "./router/station";
import { verify } from "./router/verify";
export const router = { initialize, station, verify, attach, admit };
