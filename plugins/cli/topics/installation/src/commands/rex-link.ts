import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const link = defineCommand({
  id: "rex-link",
  input: RuntimeSchema.fromTypeBox(inputs["rex-link"]),
  source: "argv",
  effect: function* ({ input, clients }: Context<"rex-link">) {
    const result = yield* clients.installation.withInvocation({}).rex.link(input);
    yield* Console.log(JSON.stringify(result));
  },
});
