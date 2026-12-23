import { inputs } from "@agent-bus/participant/client";
import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { Console } from "effect";
import type { Context } from "../services";

export const publish = defineCommand({
  id: "publish",
  input: RuntimeSchema.fromTypeBox(inputs.publish),
  source: "argv",
  effect: function* ({ input, clients }: Context<"publish">) {
    const published = yield* clients.participant.withInvocation({}).commands.publish(input);
    yield* Console.log(published.id);
    if (published.replayed === true) yield* Console.error("already sent: nothing was written");
    // The id stays the only stdout line; what the send could not wake goes to stderr.
    for (const { address, standing } of published.wake?.lacking ?? []) {
      yield* Console.error(`${address}: ${standing} at t=${published.wake?.t}`);
    }
    if (published.wake?.unlisted !== undefined)
      yield* Console.error(`${published.wake.unlisted} more not listed at t=${published.wake.t}`);
  },
});
