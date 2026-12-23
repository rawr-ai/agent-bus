import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import type { Context } from "../services";
export const admit = defineCommand({
  id: "admit",
  input: RuntimeSchema.fromTypeBox(inputs.admit),
  source: "argv",
  effect: function* ({ input, clients }: Context<"admit">) {
    return yield* clients.installation.withInvocation({}).binding.admit(input);
  },
});
