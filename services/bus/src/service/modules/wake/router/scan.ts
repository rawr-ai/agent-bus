import { LedgerError } from "@agent-bus/protocol/errors";
import { HISTORY_DEADLINE } from "@agent-bus/store/contract";
import { Effect } from "effect";
import { busFailure } from "../../../model/errors";
import { module } from "../module";

export const scan = module.scan.effect(function* ({ context, errors, input }) {
  if (context.actor !== "peer") return yield* Effect.fail(errors.FORBIDDEN());
  const { commit, ...range } = input;
  return yield* context.scan(range, commit).pipe(
    Effect.timeoutOrElse({
      duration: HISTORY_DEADLINE,
      orElse: () => Effect.fail(new LedgerError({ message: "The paired wake scan timed out." })),
    }),
    busFailure(errors)
  );
});
