import { Effect } from "effect";
import { withRequestOrigin } from "../../../../../../../src/fluree-request-summary.ts";
import { inboxResult } from "../../../../../../../src/message-carrier.ts";
import { module } from "../module";

export const read = module.read.effect(function* ({ input, context, errors }) {
  return yield* context.read({ ...input, session: input.session }).pipe(
    Effect.map(({ messages, receipt, nextReadId }) => inboxResult(messages, receipt, nextReadId)),
    withRequestOrigin("bus_read"),
    Effect.mapError((error) => {
      const { message } = error;
      switch (error._tag) {
        case "NotJoined":
          return errors.NOT_JOINED({ message });
        case "NotOwner":
          return errors.NOT_OWNER({ message });
        case "InvalidQuery":
          return errors.INVALID_QUERY({ message });
        case "LedgerError":
          return errors.LEDGER_ERROR({ message });
      }
    })
  );
});
