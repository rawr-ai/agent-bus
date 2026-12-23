import { defineCliTopicPlugin } from "@habitat-ai/sdk/plugins/cli";
import { services } from "./services";

export type { Commands } from "./services";

import { admit } from "./commands/admit";
import { attach } from "./commands/attach";
import { initialize } from "./commands/initialize";
import { verify } from "./commands/verify";
export const installationTopic = defineCliTopicPlugin({
  capability: "installation",
  services,
  commands: [initialize, verify, attach, admit],
});
