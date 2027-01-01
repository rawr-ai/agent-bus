import { defineCliTopicPlugin } from "@habitat-ai/sdk/plugins/cli";
import { services } from "./services";

export type { Commands } from "./services";

import { admit } from "./commands/admit";
import { attach } from "./commands/attach";
import { initialize } from "./commands/initialize";
import { enroll } from "./commands/rex-enroll";
import { inspect } from "./commands/rex-inspect";
import { link } from "./commands/rex-link";
import { retire } from "./commands/rex-retire";
import { station } from "./commands/station";
import { verify } from "./commands/verify";
export const installationTopic = defineCliTopicPlugin({
  capability: "installation",
  services,
  commands: [initialize, station, verify, attach, admit, enroll, link, inspect, retire],
});
