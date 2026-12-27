import { carrierBytes } from "@agent-bus/protocol/carrier";
import type { Message } from "@agent-bus/protocol/messages";
import {
  conversationMessage,
  publicMessages,
  receiptMessageV1,
} from "../../../../model/policy/message-projection";

/** Stands in for any read id when a size is measured; every read id has its length. */
const SIZING_ID = "00000000-0000-7000-8000-000000000000";

/** What a read or peek acknowledged, or would. A peek's receipt adds what `bus_ack` checks. */
export interface ReadReceipt {
  readonly readId: string;
  readonly from: number;
  readonly through: number;
  readonly replayed: boolean;
  /** Peek only: the ledger incarnation and commit the peek read at. */
  readonly basis?: { readonly ledger: string; readonly t: number };
  /** Peek only: how many messages it served and the digest of their ordered ids. */
  readonly served?: { readonly count: number; readonly digest: string };
}

const readMetadata = (receipt: ReadReceipt | undefined, nextReadId: string) => ({
  ...(receipt === undefined
    ? {}
    : {
        receipt: {
          readId: receipt.readId,
          from: receipt.from,
          through: receipt.through,
          replayed: receipt.replayed,
          ...(receipt.basis === undefined
            ? {}
            : { basis: { ledger: receipt.basis.ledger, t: receipt.basis.t } }),
          ...(receipt.served === undefined
            ? {}
            : { served: { count: receipt.served.count, digest: receipt.served.digest } }),
        },
      }),
  nextReadId,
});

/** Budget the current result, conservatively including origin even for an inbox. */
export const readResult = (
  messages: ReadonlyArray<Message>,
  receipt: ReadReceipt | undefined,
  nextReadId: string
) => ({ ...publicMessages(messages), ...readMetadata(receipt, nextReadId) });

/** The inbox omits origin from the result without changing its durable carrier. */
export const inboxResult = (
  messages: ReadonlyArray<Message>,
  receipt: ReadReceipt | undefined,
  nextReadId: string
) => ({ messages: messages.map(conversationMessage), ...readMetadata(receipt, nextReadId) });

/**
 * Reproduce v1 evidence for both consuming reads and explicit acknowledgements. A replay
 * checks this evidence, then measures the actual batch with its work references separately.
 * A larger allowance may be needed even when the stored acknowledgement matches.
 */
export const servedCarrierBytes = (
  messages: ReadonlyArray<Message>,
  from: number,
  through: number
) =>
  carrierBytes({
    messages: messages.map(receiptMessageV1),
    ...readMetadata({ readId: SIZING_ID, from, through, replayed: false }, SIZING_ID),
  });
