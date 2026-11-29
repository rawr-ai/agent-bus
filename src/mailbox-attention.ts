import { Effect } from "effect";
import { InvalidQuery, type Message } from "./domain.ts";
import type { Entry } from "./Ledger.ts";
import { carrierBytes, conversationMessage } from "./message-carrier.ts";

export const ATTENTION_ITEMS = 5;
export const ATTENTION_BYTES = 2 * 1024 * 1024;

interface Item {
  readonly reason: "direct" | "pierce";
  readonly message: ReturnType<typeof conversationMessage>;
}

export interface AttentionWindow {
  readonly items: ReadonlyArray<Item>;
  readonly nextBefore?: string;
}

/** This relation is about recorded routing, not wake delivery, activity or words in the body. */
const reasonFor = (message: Message, address: string) =>
  message.to.includes(address)
    ? ("direct" as const)
    : message.pierce?.includes(address)
      ? ("pierce" as const)
      : undefined;

/** One fresh window of a fully witnessed unread slice. The anchor itself grants no access. */
export const attentionWindow = Effect.fn("Bus.attentionWindow")(function* (
  entries: ReadonlyArray<Entry>,
  address: string,
  before: string | undefined
) {
  const matches = entries
    .flatMap(({ end, message }) => {
      const reason = reasonFor(message, address);
      return reason === undefined ? [] : [{ end, message, reason }];
    })
    .sort(
      (a, b) =>
        b.end - a.end || (a.message.id < b.message.id ? 1 : a.message.id > b.message.id ? -1 : 0)
    );
  const anchor =
    before === undefined ? -1 : matches.findIndex(({ message }) => message.id === before);
  if (before !== undefined && anchor < 0) {
    return yield* new InvalidQuery({
      message:
        "before does not name a currently matching unread message for this address. Start again without before; nothing was marked read.",
    });
  }
  const start = anchor + 1;
  let accepted: AttentionWindow = { items: [] };
  for (const [i, { end, message, reason }] of matches
    .slice(start, start + ATTENTION_ITEMS)
    .entries()) {
    const candidate = {
      items: [...accepted.items, { reason, message: conversationMessage(message) }],
      ...(start + i + 1 < matches.length ? { nextBefore: message.id } : {}),
    };
    if (carrierBytes(candidate) > ATTENTION_BYTES) {
      if (i === 0) {
        const label =
          Buffer.byteLength(message.id, "utf8") <= 128
            ? JSON.stringify(message.id)
            : `at commit ${end}`;
        return yield* new InvalidQuery({
          message: `The next full attention item ${label} exceeds the ${ATTENTION_BYTES}-byte result allowance. Nothing was marked read; ask the operator to recover this oversized entry.`,
        });
      }
      break;
    }
    accepted = candidate;
  }
  return accepted;
});
