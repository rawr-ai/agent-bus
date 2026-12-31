import type { Native } from "@agent-bus/native/contract";
import { InvalidQuery } from "@agent-bus/protocol/errors";
import { MAX_ENTRY_CARRIER_BYTES, MAX_INDEXED_FIELD_BYTES } from "@agent-bus/protocol/limits";
import type { Message } from "@agent-bus/protocol/messages";
import { Effect } from "effect";
import { messageCarrierBytes } from "./message-projection";
import type { Ownership } from "./ownership";
import type { Subscriber } from "./subscriptions";

export type EntryOrigin = Native["originFor"] | undefined;
export type OriginSource = Subscriber | { readonly joinCwd: string };

/** A join supplies its own cwd. A stored cwd belongs to the installation that recorded the join. */
export const originFields = (
  lookup: EntryOrigin,
  local: Ownership["local"],
  source: OriginSource
): Effect.Effect<Pick<Message, "origin">> => {
  if (lookup === undefined || ("presence" in source && !local(source))) return Effect.succeed({});
  const cwd = "joinCwd" in source ? source.joinCwd : source.cwd;
  return Effect.map(lookup(cwd), (origin) => ({ origin }));
};

/** Whether one full-text-indexed value fits; the single test every caller and the store share. */
export const indexable = (text: string | undefined) =>
  text === undefined || Buffer.byteLength(text, "utf8") <= MAX_INDEXED_FIELD_BYTES;

/**
 * The ledger's own check before it sends an entry: callers refuse first, so this is reached only
 * by a caller that skipped them. A definite refusal; nothing was sent.
 */
export const storable = (message: Message) =>
  indexable(message.body) && indexable(message.subject)
    ? Effect.void
    : Effect.fail(
        new InvalidQuery({
          message: `This entry's body or subject is over the ${MAX_INDEXED_FIELD_BYTES}-byte limit for searchable text, so the ledger did not send it. Nothing was sent or written.`,
        })
      );

/**
 * Refuses, before anything is written, a new message whose read carrier exceeds its bound or
 * whose body or subject is over the searchable-text bound.
 */
export const admitEntry = (message: Message) => {
  for (const [field, text] of [
    ["body", message.body],
    ["subject", message.subject],
  ] as const) {
    if (!indexable(text)) {
      return Effect.fail(
        new InvalidQuery({
          message: `This message's ${field} takes ${Buffer.byteLength(text ?? "", "utf8")} UTF-8 bytes, over the ${MAX_INDEXED_FIELD_BYTES}-byte limit for searchable text. Nothing was sent or written. Keep it shorter and link to longer content (a file path, URL or commit).`,
        })
      );
    }
  }
  const bytes = messageCarrierBytes([message]);
  return bytes <= MAX_ENTRY_CARRIER_BYTES
    ? Effect.void
    : Effect.fail(
        new InvalidQuery({
          message: `This message is too large: including origin, text and structured copies and their JSON escaping, it takes ${bytes} bytes, over the ${MAX_ENTRY_CARRIER_BYTES}-byte limit. Nothing was sent or written. Keep the message short and link to large content (a file path, URL or commit) instead.`,
        })
      );
};
