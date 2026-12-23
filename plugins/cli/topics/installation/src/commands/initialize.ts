import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import type { Context } from "../services";
export const initialize = defineCommand({
  id: "initialize",
  input: RuntimeSchema.fromTypeBox(inputs.initialize),
  source: "argv",
  effect: function* ({ input, clients }: Context<"initialize">) {
    yield* clients.installation.withInvocation({}).binding.initialize(input);
  },
});
