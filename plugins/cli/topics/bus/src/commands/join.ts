import { inputs } from "@agent-bus/participant/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const join = defineCommand({
  id: "join",
  input: RuntimeSchema.fromTypeBox(inputs.join),
  source: "argv",
  effect: function* ({ input, clients }: Context<"join">) {
    const joined = yield* clients.participant.withInvocation({}).commands.join(input);
    const topics = joined.topics === undefined ? "" : `; topics: ${JSON.stringify(joined.topics)}`;
    const effective =
      input.associations === undefined
        ? ""
        : `; associations: ${JSON.stringify(joined.associations)}`;
    yield* Console.log(`joined as ${joined.address}${topics}${effective}`);
    if (input.orient) {
      yield* Console.log(
        joined.orientation === undefined
          ? "Orientation unavailable after the committed join; retry read-only with agent-bus orient. Do not rejoin."
          : JSON.stringify(joined.orientation)
      );
    }
  },
});
