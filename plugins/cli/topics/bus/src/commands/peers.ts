import { inputs } from "@agent-bus/participant/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const peers = defineCommand({
  id: "peers",
  input: RuntimeSchema.fromTypeBox(inputs.peers),
  source: "argv",
  effect: function* ({ input, clients }: Context<"peers">) {
    const { peers } = yield* clients.participant.withInvocation({}).commands.peers(input);
    for (const peer of peers) {
      const topics = peer.topics.length === 0 ? "" : ` #${peer.topics.join(" #")}`;
      const host = peer.host === undefined ? "" : ` on ${peer.host}`;
      const note = peer.note === undefined ? "" : ` — ${peer.note}`;
      yield* Console.log(`${peer.address} (${peer.runtime})${host}${topics}${note}`);
    }
  },
});
