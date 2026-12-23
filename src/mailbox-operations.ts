import { Effect } from "effect";
import type { Bus, ReadOutcome } from "./Bus.ts";
import { withRequestOrigin } from "./fluree-request-summary.ts";
import type {
  AckInput,
  AttentionInput,
  ReadInput,
  ReadResult,
  WaitInput,
} from "./mailbox-contract.ts";
import { inboxResult } from "./message-carrier.ts";
import { MAX_WAIT_SECONDS } from "./timing.ts";

// Render only after the Bus admits the batch using its durable v1 carrier.
const readResult: (outcome: ReadOutcome) => typeof ReadResult.Type = ({
  messages,
  receipt,
  nextReadId,
}) => inboxResult(messages, receipt, nextReadId);

export const mailboxOperations = (bus: Bus["Service"]) => ({
  attention: (params: typeof AttentionInput.Type) =>
    bus.attention({ ...params, session: params.session }).pipe(withRequestOrigin("bus_attention")),
  read: (params: typeof ReadInput.Type) =>
    bus
      .read({ ...params, session: params.session })
      .pipe(Effect.map(readResult), withRequestOrigin("bus_read")),
  wait: ({ timeoutSeconds, ...params }: typeof WaitInput.Type) =>
    bus
      .wait({
        ...params,
        session: params.session,
        timeoutSeconds: timeoutSeconds ?? MAX_WAIT_SECONDS,
      })
      .pipe(Effect.map(readResult), withRequestOrigin("bus_wait")),
  ack: (params: typeof AckInput.Type) =>
    bus.ack({ ...params, session: params.session }).pipe(withRequestOrigin("bus_write")),
});
