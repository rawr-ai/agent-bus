import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const inspect = defineCommand({
  id: "rex-inspect",
  input: RuntimeSchema.fromTypeBox(inputs["rex-inspect"]),
  source: "argv",
  effect: function* ({ input, clients }: Context<"rex-inspect">) {
    const result = yield* clients.installation.withInvocation({}).rex.inspect(input);
    yield* Console.log(JSON.stringify(result));
  },
});
