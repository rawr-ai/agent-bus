import { inputs } from "@agent-bus/participant/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const orient = defineCommand({
  id: "orient",
  input: RuntimeSchema.fromTypeBox(inputs.orient),
  source: "argv",
  effect: function* ({ input, clients }: Context<"orient">) {
    const result = yield* clients.participant.withInvocation({}).commands.orient(input);
    yield* Console.log(JSON.stringify(result));
  },
});
