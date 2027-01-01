import { defineCommand } from "@habitat-ai/sdk/plugins/cli/effect";
import { RuntimeSchema } from "@habitat-ai/sdk/runtime/schema";
import { inputs } from "../inputs";
import type { Context } from "../services";

export const station = defineCommand({
  id: "station",
  input: RuntimeSchema.fromTypeBox(inputs.station),
  source: "argv",
  effect: function* ({ input, clients }: Context<"station">) {
    return yield* clients.installation.withInvocation({}).binding.station(input);
  },
});
