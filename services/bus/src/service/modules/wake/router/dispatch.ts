import { withRequestOrigin } from "@agent-bus/store/observation";
import { Effect } from "effect";
import { module } from "../module";

export const dispatch = module.dispatch.effect(function* ({ context, errors, input }) {
  if (context.actor !== "dispatch" || !context.dispatch)
    return yield* Effect.fail(errors.FORBIDDEN());
  return yield* context.dispatch(input).pipe(withRequestOrigin("codex_delivery"));
});
