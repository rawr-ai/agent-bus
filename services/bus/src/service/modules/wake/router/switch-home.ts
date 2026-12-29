import { SwitchResult } from "@agent-bus/protocol/switch";
import { Effect, Schema } from "effect";
import { module } from "../module";

const decode = Schema.decodeUnknownOption(SwitchResult, { onExcessProperty: "error" });
export const switchHome = module.switchHome.effect(function* ({ context, errors, input }) {
  if (context.actor !== "switch") return yield* Effect.fail(errors.FORBIDDEN());
  if (context.switchHome) {
    const result = decode(yield* context.switchHome(input));
    if (result._tag === "Some") return result.value;
  }
  return { phase: "unknown" as const };
});
