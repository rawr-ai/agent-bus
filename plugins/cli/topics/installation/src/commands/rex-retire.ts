import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const retire = defineCommand({
  id: "rex-retire",
  input: RuntimeSchema.fromTypeBox(inputs["rex-retire"]),
  source: "argv",
  effect: function* ({ input, clients }: Context<"rex-retire">) {
    const result = yield* clients.installation.withInvocation({}).rex.retire(input);
    yield* Console.log(JSON.stringify(result));
  },
});
