import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import type { Context } from "../services";
export const attach = defineCommand({
  id: "attach",
  input: RuntimeSchema.fromTypeBox(inputs.attach),
  source: "argv",
  effect: function* ({ input, clients }: Context<"attach">) {
    yield* clients.installation.withInvocation({}).binding.attach(input);
  },
});
