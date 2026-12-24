import { carrierBytes } from "@agent-bus/protocol/carrier";
import { InvalidQuery, LedgerError } from "@agent-bus/protocol/errors";
import { ATTENTION_BYTES, ATTENTION_ITEMS } from "@agent-bus/protocol/mailbox";
import { type Message } from "@agent-bus/protocol/messages";
import type { Route } from "@agent-bus/store/contract";
import { HISTORY_DEADLINE } from "@agent-bus/store/contract";
import { Effect } from "effect";
import { type Entry, type LocatedSlice, messageIri } from "../../../../../../../../src/Ledger.ts";
import { expired } from "../../../../../../../../src/mailbox-deadline.ts";
import type { Pin } from "../../../../../../../../src/Query.ts";
import { pairedScan } from "../../../../model/policy";
import {
  incompleteMailbox,
  type MailboxReader,
  readMailboxSlice,
} from "../../../../model/policy/mailbox-read.ts";
import { conversationMessage } from "../../../../model/policy/message-projection";
import { isFor, type Subscriber } from "../../../../model/policy/subscriptions";

interface Item {
  readonly reason: "direct" | "pierce";
  readonly message: ReturnType<typeof conversationMessage>;
}

export interface AttentionWindow {
  readonly items: ReadonlyArray<Item>;
  readonly nextBefore?: string;
}

/** This relation is about recorded routing, not wake delivery, activity or words in the body. */
const reasonFor = (message: Route["message"], address: string) =>
  message.to.includes(address)
    ? ("direct" as const)
    : message.pierce?.includes(address)
      ? ("pierce" as const)
      : undefined;

/** One fresh window of a fully witnessed unread slice. The anchor itself grants no access. */
const selectWindow = <A extends Route, E>(
  entries: ReadonlyArray<A>,
  address: string,
  before: string | undefined,
  load: (entry: A) => Effect.Effect<Message, E>
) =>
  Effect.gen(function* () {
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
      const message = yield* load(entry);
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

export const attentionWindow = (
  entries: ReadonlyArray<Entry>,
  address: string,
  before: string | undefined
) =>
  selectWindow(entries, address, before, ({ message }) => Effect.succeed(message)).pipe(
    Effect.withSpan("Bus.attentionWindow")
  );

const routing = ({ id, ts, to, pierce }: Route["message"]) => JSON.stringify([id, ts, to, pierce]);

/** Check the whole unread range afresh. Read all carriers at each selected transaction once.
 * Like the full history reader, this requires one stable append-only lineage throughout the call. */
export const readAttention = (
  ledger: MailboxReader,
  { subscriber, position, cut }: { subscriber: Subscriber; position: number; cut: Pin },
  basis: string,
  before: string | undefined
) =>
  Effect.gen(function* () {
    const { address } = subscriber;
    const remote = pairedScan(ledger, cut, position, ledger.nativeCommitFor?.(cut));
    if (remote === undefined) {
      const { entries, damage } = yield* readMailboxSlice(ledger, position, cut, subscriber);
      if (damage !== undefined) return yield* incompleteMailbox(damage);
      return yield* attentionWindow(entries, address, before);
    }

    return yield* Effect.gen(function* () {
      const { routes } = yield* remote.scan(
        { from: position, cut, address, topics: subscriber.presence.topics },
        remote.commit,
        JSON.stringify([position, basis])
      );
      // Descending order keeps ties adjacent. Retain only the current transaction.
      let group: LocatedSlice | undefined;
      const load = ({ end, message }: Route) =>
        Effect.gen(function* () {
          if (group?.next !== end)
            group = yield* ledger.readAt(end - 1, { incarnation: cut.incarnation, head: end });
          const matches = group.entries.filter(({ subject }) => subject === messageIri(message.id));
          const found = matches[0];
          if (
            group.next !== end ||
            matches.length !== 1 ||
            found === undefined ||
            found.end !== end ||
            found.message.kind !== "message" ||
            !isFor(found.message, subscriber) ||
            routing(found.message) !== routing(message)
          )
            return yield* incompleteMailbox(end);
          return found.message;
        });
      const page = yield* Effect.result(selectWindow(routes, address, before, load));
      if ((yield* ledger.sourceCommitAt(cut)) !== remote.commit)
        return yield* new LedgerError({
          message: "The native commit changed during attention. Nothing was marked read.",
        });
      return page._tag === "Failure" ? yield* Effect.fail(page.failure) : page.success;
    }).pipe(
      Effect.timeoutOrElse({ duration: HISTORY_DEADLINE, orElse: () => expired("attention") }),
      Effect.withSpan("Bus.attentionWindow")
    );
  });
