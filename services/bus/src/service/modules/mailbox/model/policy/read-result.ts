import { carrierBytes } from "@agent-bus/protocol/carrier";
import type { Message } from "@agent-bus/protocol/messages";
import { conversationMessage, publicMessages } from "../../../../model/policy/message-projection";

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

/** Use the full v1 shape for durable evidence and for conservative, cross-version byte admission. */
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
 * The bytes an acknowledgement records as its carrier: the read-shaped public result of exactly
 * that batch, with a receipt saying `replayed: false` and a 36-character `nextReadId`. A read
 * budgets that size and a replay two bytes less (`true`, in each copy), so a batch that fitted
 * fits again even with the old projection. A peek's receipt is larger, but `bus_ack` records
 * this same canonical size. It is compared on replay and never used to compute a position.
 */
export const servedCarrierBytes = (
  messages: ReadonlyArray<Message>,
  from: number,
  through: number
) =>
  carrierBytes(
    readResult(messages, { readId: SIZING_ID, from, through, replayed: false }, SIZING_ID)
  );
