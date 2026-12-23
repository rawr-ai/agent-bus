import { Effect } from "effect";
import { withRequestOrigin } from "../../../../../../../../src/fluree-request-summary.ts";
import type {
  AckInput,
  AttentionInput,
  ReadInput,
  ReadResult,
  WaitInput,
} from "../../../../../../../../src/mailbox-contract.ts";
import { inboxResult } from "../../../../../../../../src/message-carrier.ts";
import { MAX_WAIT_SECONDS } from "../../../../../../../../src/timing.ts";
import type { makeMailboxReader, ReadOutcome } from "./reader";

// Render only after the Bus admits the batch using its durable v1 carrier.
const readResult: (outcome: ReadOutcome) => typeof ReadResult.Type = ({
  messages,
  receipt,
  nextReadId,
}) => inboxResult(messages, receipt, nextReadId);

export const mailboxOperations = (mailbox: ReturnType<typeof makeMailboxReader>) => ({
  attention: (params: typeof AttentionInput.Type) =>
    mailbox
      .attention({ ...params, session: params.session })
      .pipe(withRequestOrigin("bus_attention")),
  read: (params: typeof ReadInput.Type) =>
    mailbox
      .read({ ...params, session: params.session })
      .pipe(Effect.map(readResult), withRequestOrigin("bus_read")),
  wait: ({ timeoutSeconds, ...params }: typeof WaitInput.Type) =>
    mailbox
      .wait({
        ...params,
        session: params.session,
        timeoutSeconds: timeoutSeconds ?? MAX_WAIT_SECONDS,
      })
      .pipe(Effect.map(readResult), withRequestOrigin("bus_wait")),
  ack: (params: typeof AckInput.Type) =>
    mailbox.ack({ ...params, session: params.session }).pipe(withRequestOrigin("bus_write")),
});
