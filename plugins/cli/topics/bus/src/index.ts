import { defineCliTopicPlugin } from "@habitat-ai/sdk/plugins/cli";
import { join } from "./commands/join";
import { orient } from "./commands/orient";
import { peers } from "./commands/peers";
import { publish } from "./commands/publish";
import { services } from "./services";

export type { Commands } from "./services";
export const participantTopic = defineCliTopicPlugin.factory()({
  capability: "bus",
  services,
  commands: [join, orient, publish, peers],
})();
