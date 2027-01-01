import type { AddressPermits } from "@agent-bus/coordination/contract";
import {
  InvalidQuery,
  LedgerError,
  NotJoined,
  NotOwner,
  type PresenceConflict,
} from "@agent-bus/protocol/errors";
import { validSession } from "@agent-bus/protocol/identity";
import { WAKE_LISTED_BYTES } from "@agent-bus/protocol/limits";
import {
  Message,
  MessageReferences,
  messageReferences,
  type RecipientStanding,
} from "@agent-bus/protocol/messages";
import type { Ledger, Pin } from "@agent-bus/store/contract";
import { Effect, Option, Schema } from "effect";
import type { Ownership, StandingPolicy } from "../../../../model/policy";
import { canonicalJson } from "../../../../model/policy/canonical";
import {
  admitEntry,
  type EntryOrigin,
  originFields,
} from "../../../../model/policy/entry-admission";
import { validEntryId } from "../../../../model/policy/entry-identity.ts";
import { isFor, latestPresences, type Subscriber } from "../../../../model/policy/subscriptions";
import { readableEntry } from "./stored-entry";
import { lackingWake } from "./wake-notice";

export interface PublishInput extends MessageReferences {
  readonly from: string;
  /** The sending session, which must own `from`. */
  readonly session: string | undefined;
  readonly to: ReadonlyArray<string>;
  readonly body: string;
  readonly subject?: string | undefined;
  readonly replyTo?: string | undefined;
  /**
   * Audience members to wake despite inactivity or mutes, or "all" of those who would otherwise
   * be suppressed, which first returns NOT_SENT with that set and a digest to `confirm`.
   */
  readonly pierce?: ReadonlyArray<string> | "all" | undefined;
  /** The digest of a NOT_SENT pierce of all, to send exactly that set. */
  readonly confirm?: string | undefined;
  /**
   * A lowercase UUIDv7 naming this send and all its retries; it becomes the message's id. The
   * entry stored under it decides a retry: the same send returns the original, replayed.
   */
  readonly operation?: string | undefined;
}

/**
 * Direct recipients whose wake prerequisites the sender's own ownership read showed lacking, at
 * that read's commit `t`, before the send was appended. Recipients can join, leave or renew after
 * it; and its absence never means a wake routes or will arrive.
 */
export interface WakeNotice {
  /** The incarnation and commit of the read, as a query's snapshot names them. */
  readonly ledger: string;
  readonly t: number;
  /** The first of them, in `to` order, whose JSON array fits {@link WAKE_LISTED_BYTES}; possibly none. */
  readonly lacking: ReadonlyArray<{
    readonly address: string;
    readonly standing: RecipientStanding;
  }>;
  /** How many more lacked beyond those listed, when any did. */
  readonly unlisted?: number;
}

/** The longest prefix of `rows` whose JSON array fits the budget, and how many it leaves out. */
const listWithin = <A>(rows: ReadonlyArray<A>, budget: number) => {
  let used = 2; // the brackets
  let listed = 0;
  for (const row of rows) {
    used += Buffer.byteLength(JSON.stringify(row), "utf8") + (listed > 0 ? 1 : 0);
    if (used > budget) break;
    listed += 1;
  }
  return { listed: rows.slice(0, listed), unlisted: rows.length - listed };
};

/** A sent message, with the wake notice its sender's presence observation produced, if any. */
export interface Posted {
  readonly message: Message;
  readonly wake?: WakeNotice;
  /**
   * This call wrote nothing: the message was already stored under its operation. Absent, the
   * message is stored once under that id; it does not say this call was the one that wrote it.
   */
  readonly replayed?: true;
}

/** A pierce of all that was not confirmed: nothing was written. */
export interface NotSent {
  readonly status: "NOT_SENT";
  /** The audience members the message would otherwise not wake, sorted. */
  readonly bypass: ReadonlyArray<string>;
  /** Pass as `confirm`, with the same message, to send it piercing exactly `bypass`. */
  readonly digest: string;
}

type PublishError = LedgerError | NotJoined | NotOwner | PresenceConflict | InvalidQuery;

const decodeReferences = Schema.decodeUnknownOption(MessageReferences, {
  onExcessProperty: "error",
});

/**
 * A send's retry identity: what the caller asked for, with the pierce set it resolved to, never
 * its id, time or origin. A NOT_SENT digest hashes exactly this.
 */
const sendIntentOf = (
  draft: Pick<Message, "from" | "to" | "subject" | "body" | "kind" | "replyTo"> & MessageReferences,
  bypass: ReadonlyArray<string>
) =>
  canonicalJson({
    from: draft.from,
    to: draft.to,
    subject: draft.subject,
    body: draft.body,
    kind: draft.kind,
    replyTo: draft.replyTo,
    ...messageReferences(draft),
    bypass,
  });

const digestOf = (draft: Parameters<typeof sendIntentOf>[0], bypass: ReadonlyArray<string>) =>
  new Bun.CryptoHasher("sha256").update(sendIntentOf(draft, bypass)).digest("hex");

/** A named pierce as it is stored: once each, without the direct recipients, sorted. */
const namedPierce = (pierce: ReadonlyArray<string>, to: ReadonlyArray<string>) =>
  [...new Set(pierce)].filter((address) => !to.includes(address)).sort();

export function makePublish(
  {
    ownedIn,
    local,
    peers,
    touch,
    now,
    conflict,
  }: Pick<Ownership, "ownedIn" | "local" | "peers" | "touch" | "now" | "conflict">,
  ledger: Pick<Ledger["Service"], "presenceAt" | "admit" | "readEntry" | "end">,
  permits: Pick<AddressPermits, "claiming">,
  standing: StandingPolicy,
  originFor: EntryOrigin,
  storedEntryBytes: number,
  noteDirect?: (address: string, t: number, installation: string) => void
) {
  /**
   * Ownership and the wake notice come from one presence read under the sender's claiming
   * lock. The ledger admits the send only if the sender's presence has not changed since
   * that read, including on another machine. The wake notice still describes the earlier cut.
   */
  function publish(
    input: PublishInput & { readonly pierce?: ReadonlyArray<string> | undefined }
  ): Effect.Effect<Posted, PublishError>;
  function publish(input: PublishInput): Effect.Effect<Posted | NotSent, PublishError>;
  function publish(input: PublishInput): Effect.Effect<Posted | NotSent, PublishError> {
    return Effect.gen(function* () {
      const { operation } = input;
      if (operation !== undefined && !validEntryId(operation)) {
        return yield* new InvalidQuery({
          message:
            "operation must be a lowercase UUIDv7, the same for every retry of this send. Nothing was sent.",
        });
      }
      /**
       * Ownership, required on every attempt. A retry's refusal says nothing of an earlier
       * attempt under the operation, which may have committed; nor does it reveal one.
       */
      const owns = (presences: ReadonlyMap<string, Subscriber>) =>
        ownedIn(presences, input.from, input.session).pipe(
          Effect.mapError((error) => {
            if (operation === undefined || !validSession(input.session)) return error;
            const fields = {
              address: input.from,
              message: `${input.from} is not held by this session, so the bus cannot answer for operation ${operation}: an earlier attempt under it may have committed. Read whether it did from history before sending this message again.`,
            };
            return error._tag === "NotJoined" ? new NotJoined(fields) : new NotOwner(fields);
          })
        );
      const read = yield* ledger.presenceAt();
      const all = latestPresences(read.entries);
      const sender = yield* owns(all);
      const references = decodeReferences(messageReferences(input));
      if (Option.isNone(references)) {
        return yield* new InvalidQuery({
          message:
            "Invalid work reference. Supply a scoped namespace, an exact ID and an optional HTTPS link. Nothing was written.",
        });
      }
      yield* touch(input.from);
      const lacking = lackingWake(all, input.from, input.to);
      const { listed, unlisted } = listWithin(lacking, WAKE_LISTED_BYTES);
      const wake: WakeNotice | undefined =
        lacking.length === 0
          ? undefined
          : {
              ledger: read.cut.incarnation,
              t: read.cut.head,
              lacking: listed,
              ...(unlisted > 0 ? { unlisted } : {}),
            };
      const posted = (message: Message, replayed: boolean): Posted => ({
        message,
        ...(wake === undefined ? {} : { wake }),
        ...(replayed ? { replayed: true as const } : {}),
      });
      const intent = {
        from: input.from,
        to: [...input.to],
        kind: "message",
        body: input.body,
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
        ...references.value,
      } as const;
      const mismatch = (id: string) =>
        new InvalidQuery({
          code: "IDENTITY_MISMATCH",
          message: `operation ${id} already names another entry than this send. The sender, audience, subject, body, replyTo, work reference or pierce differs. Nothing was written. Use a new operation for a new message.`,
        });
      const unconfirmed = (id: string) =>
        new LedgerError({
          message: `The bus could not confirm whether this message was sent: it may have committed as ${id}. Retry the identical call with operation ${id}: it returns the message if it was stored and sends it once if not.`,
        });
      /**
       * Whether a stored entry is this send: the same sender, `to` exactly as given (order and
       * duplicates included, as the digest hashes it), subject, body, replyTo, references and pierce set.
       * A named pierce compares as it is stored. A pierce of all is the stored set this call's
       * `confirm` names, so a retry is decided by what was sent, not by the set now; without
       * `confirm` it is not the confirmed send.
       */
      const isThisSend = (stored: Message) => {
        if (stored.kind !== "message" || stored.from !== input.from) return false;
        const bypass = stored.pierce ?? [];
        const recordedIntent = sendIntentOf(stored, bypass);
        if (input.pierce === "all") {
          return (
            sendIntentOf(intent, bypass) === recordedIntent &&
            input.confirm === digestOf(stored, bypass)
          );
        }
        const named = input.pierce === undefined ? [] : namedPierce(input.pierce, intent.to);
        return sendIntentOf(intent, named) === recordedIntent;
      };
      // The sender's observation can suggest a visit. Only the locked delivery can authorize it.
      const note = (message: Message, t: number) => {
        if (!noteDirect || message.to.length !== 1) return;
        const [address] = message.to;
        if (!address || address === message.from || address === "*" || address.startsWith("#")) {
          return;
        }
        const peer = all.get(address);
        if (
          peer?.presence.status !== "joined" ||
          !peer.presence.installation ||
          peer.presence.runtime !== "codex" ||
          peer.presence.codexThreadId === undefined
        ) {
          return;
        }
        try {
          noteDirect(address, t, peer.presence.installation);
        } catch {
          // Losing a scheduling hint cannot turn a settled send into a failure.
        }
      };
      let absentAt: Pin | undefined;
      const store = Effect.fn("Bus.publish.store")(function* (message: Message) {
        // Only a new send reaches here. Its entry as stored, pierce set included, must fit
        // the point read that settles its retries, with or without an operation: one sent
        // without is retried under the id an unconfirmed error names.
        yield* readableEntry(message, storedEntryBytes);
        const mode = operation === undefined ? undefined : "keyed";
        const admission = yield* ledger.admit(message, read.cut, mode);
        if (admission.status === "REFUSED") {
          // The write is definitively refused even if the reason cannot be read back.
          const state = yield* Effect.option(ledger.presenceAt(admission.cut.head));
          if (Option.isSome(state)) {
            yield* owns(latestPresences(state.value.entries));
          }
        }
        if (operation === undefined) {
          if (admission.status === "UNKNOWN") return yield* unconfirmed(message.id);
          if (admission.status === "REFUSED") return yield* conflict(input.from);
          note(message, admission.cut.head);
          return posted(message, false);
        }
        // The entry stored under the operation decides every outcome: an earlier or racing
        // attempt's entry refuses this insert, or answers it as a no-op at its own commit.
        const settled = admission.settled ?? (yield* ledger.readEntry(message.id));
        if (settled.status === "FOUND") {
          if (!isThisSend(settled.message)) return yield* mismatch(message.id);
          // `replayed` is reported only where it is certain this call wrote nothing: the insert
          // was refused, or the stored entry carries another attempt's time or origin. Its
          // absence never says which attempt wrote the entry: an admission or an unknown
          // outcome can be another attempt's identical entry, read at its commit, and two
          // attempts with one time and origin can't be told apart.
          const wroteNothing =
            admission.status === "REFUSED" ||
            settled.message.ts !== message.ts ||
            canonicalJson(settled.message.origin) !== canonicalJson(message.origin);
          // Two attempts can observe the same new entry. Report its commit, never the
          // later observation head, even when the admission answer was lost.
          if (
            admission.status !== "REFUSED" &&
            absentAt !== undefined &&
            settled.cut.incarnation === absentAt.incarnation &&
            settled.t > absentAt.head
          ) {
            note(settled.message, settled.t);
          }
          return posted(settled.message, wroteNothing);
        }
        if (settled.status === "ABSENT" && admission.status === "REFUSED") {
          return yield* conflict(input.from);
        }
        return yield* unconfirmed(message.id);
      });
      // A send already stored under the operation is returned before anything outside its
      // intent is checked: its carrier was admitted when it was stored, and this attempt's
      // origin, which the carrier counts and the intent ignores, may since have grown. Nor is
      // its pierce set resolved again, and nothing is written.
      if (operation !== undefined) {
        const recorded = yield* ledger.readEntry(operation);
        if (recorded.status === "FOUND") {
          if (!isThisSend(recorded.message)) return yield* mismatch(operation);
          return posted(recorded.message, true);
        }
        if (recorded.status !== "ABSENT") {
          return yield* new LedgerError({
            message: `The entry under operation ${operation} could not be read, so nothing was sent. Retry the identical call with the same operation.`,
          });
        }
        absentAt = recorded.cut;
      }
      // Only a new send is admitted. The optional pierce set changes routing, not the public
      // read carrier.
      const draft = new Message({
        id: operation ?? Bun.randomUUIDv7(),
        ts: yield* now,
        ...intent,
        ...(yield* originFields(originFor, local, sender)),
      });
      yield* admitEntry(draft);
      if (input.pierce === undefined) return yield* store(draft);
      const audience = (yield* peers).filter((peer) => isFor(draft, peer));
      let pierce: Array<string>;
      if (input.pierce === "all") {
        const head = yield* ledger.end;
        const allowsAmbient = standing.ambientPass();
        pierce = [];
        for (const peer of audience) {
          if (draft.to.includes(peer.address)) continue;
          // A failed standing read must fail the preview rather than invent a bypass set.
          const state = yield* standing.standingAt(peer.address, head);
          if (!(yield* allowsAmbient(state, peer, draft, head))) pierce.push(peer.address);
        }
        pierce.sort();
        const digest = digestOf(draft, pierce);
        if (input.confirm !== digest) {
          return { status: "NOT_SENT", bypass: pierce, digest } satisfies NotSent;
        }
      } else {
        const outside = input.pierce.find(
          (address) => !audience.some((peer) => peer.address === address)
        );
        if (outside !== undefined) {
          return yield* new InvalidQuery({
            message: `${outside} is not in this message's audience: pierce names only joined peers it already reaches. Nothing was sent.`,
          });
        }
        pierce = namedPierce(input.pierce, draft.to);
      }
      return yield* store(pierce.length === 0 ? draft : new Message({ ...draft, pierce }));
    }).pipe(permits.claiming(input.from), Effect.withSpan("Bus.publish"));
  }

  return publish;
}
