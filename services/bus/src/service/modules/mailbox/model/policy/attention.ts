import { carrierBytes } from "@agent-bus/protocol/carrier";
import { InvalidQuery, LedgerError } from "@agent-bus/protocol/errors";
import { ATTENTION_BYTES, ATTENTION_ITEMS } from "@agent-bus/protocol/mailbox";
import type { Message } from "@agent-bus/protocol/messages";
import { type Entry, HISTORY_DEADLINE } from "@agent-bus/store/contract";
import { expired } from "@agent-bus/store/observation";
import { Effect } from "effect";
import {
  incompleteMailbox,
  type MailboxBasis,
  type MailboxReader,
  readMailboxSlice,
} from "../../../../model/policy/mailbox-read.ts";
import { conversationMessage } from "../../../../model/policy/message-projection";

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
    .flatMap((entry) => {
      const reason = reasonFor(entry.message, address);
      return reason === undefined ? [] : [{ entry, reason }];
    })
    .sort(
      ({ entry: a }, { entry: b }) =>
        b.end - a.end || (a.message.id < b.message.id ? 1 : a.message.id > b.message.id ? -1 : 0)
    );
  const anchor =
    before === undefined ? -1 : matches.findIndex(({ entry }) => entry.message.id === before);
  if (before !== undefined && anchor < 0) {
    return yield* new InvalidQuery({
      message:
        "before does not name a currently matching unread message for this address. Start again without before; nothing was marked read.",
    });
  }
  const start = anchor + 1;
  let accepted: AttentionWindow = { items: [] };
  for (const [i, { entry, reason }] of matches.slice(start, start + ATTENTION_ITEMS).entries()) {
    const { message } = entry;
    const candidate = {
      items: [...accepted.items, { reason, message: conversationMessage(message) }],
      ...(start + i + 1 < matches.length ? { nextBefore: message.id } : {}),
    };
    if (carrierBytes(candidate) > ATTENTION_BYTES) {
      if (i === 0) {
        const label =
          Buffer.byteLength(message.id, "utf8") <= 128
            ? JSON.stringify(message.id)
            : `at commit ${entry.end}`;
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

/** The complete slice already carries each message. Check its original commit
 * after forming the page, including when there are no matching messages. */
export const readAttention = (
  ledger: MailboxReader,
  { subscriber, position, cut }: MailboxBasis,
  before: string | undefined
) =>
  Effect.gen(function* () {
    const commit = ledger.nativeCommitFor?.(cut);
    const { entries, damage } = yield* readMailboxSlice(ledger, position, cut, subscriber);
    if (damage !== undefined) return yield* incompleteMailbox(damage);
    const page = yield* Effect.result(attentionWindow(entries, subscriber.address, before));
    if (commit !== undefined && (yield* ledger.sourceCommitAt(cut)) !== commit)
      return yield* new LedgerError({
        message: "The native commit changed during attention. Nothing was marked read.",
      });
    return page._tag === "Failure" ? yield* Effect.fail(page.failure) : page.success;
  }).pipe(Effect.timeoutOrElse({ duration: HISTORY_DEADLINE, orElse: () => expired("attention") }));
