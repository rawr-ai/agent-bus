import { inputs } from "@agent-bus/installation/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const enroll = defineCommand({
  id: "rex-enroll",
  input: RuntimeSchema.fromTypeBox(inputs["rex-enroll"]),
  source: "argv",
  effect: function* ({ input, clients }: Context<"rex-enroll">) {
    const result = yield* clients.installation.withInvocation({}).rex.enroll(input);
    yield* Console.log(JSON.stringify(result));
  },
});
