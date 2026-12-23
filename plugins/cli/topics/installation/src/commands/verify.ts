import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import { serveBindingCapability } from "../../../../../../src/serve-binding.ts";
import type { Context } from "../services";
export const verify = defineCommand({
  id: "verify",
  input: RuntimeSchema.fromTypeBox(inputs.verify),
  source: "argv",
  effect: function* ({ input, clients }: Context<"verify">) {
    const status = yield* clients.installation.withInvocation({}).binding.verify(input);
    yield* Console.log(status === "bound" ? serveBindingCapability : "first-create-reservation-v1");
  },
});
