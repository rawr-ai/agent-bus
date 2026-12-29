import { type LedgerError } from "@agent-bus/protocol/errors";
import { type Message } from "@agent-bus/protocol/messages";
import type { WakeBinding } from "@agent-bus/protocol/wake";
import type { Ledger, Pin } from "@agent-bus/store/contract";
import { Effect } from "effect";
import type { makeMailboxAccess, WakeAccess } from "../../../../model/policy";
import {
  hintBasis,
  type MailboxBasis,
  type MailboxReader,
} from "../../../../model/policy/mailbox-read.ts";
import { NativePresenceRead } from "../../../../model/policy/native-activity.ts";
import { latestPresences, runOf, type Subscriber } from "../../../../model/policy/subscriptions";
import { advancingWakeReader, encodeProof } from "./proof";

/** Process-wide retained routing bytes and keys for native Codex wake. */
const MAX_NATIVE_WAKE_PROOF_BYTES = 512 * 1024;

/**
 * A subscriber as it is under its address's lock, and its unread messages that may wake it, with
 * what a wake needs to tell new mail from mail it already rang for: the ids of all the
 * subscriber's unread mail, held back or not, and its read position.
 */
type WakeMessage = Pick<Message, "id" | "ts" | "to" | "pierce">;
interface DeliveryEntry<M extends WakeMessage> {
  readonly end: number;
  readonly message: M;
}

export interface Pending<M extends WakeMessage = Message> {
  readonly subscriber: Subscriber;
  readonly messages: ReadonlyArray<M>;
  readonly unread: ReadonlyArray<string>;
  readonly cursor: number;
}
export type WakePending = Pending<WakeMessage>;

export type Coverage = NonNullable<Parameters<WakeAccess["cover"]>[0]>;
export type CoverageSince = (previous: Coverage | undefined) => ReturnType<WakeAccess["cover"]>;

/** Use the same presence cut as the mailbox decision, including on an empty read. */
export const wakeBinding = (subscriber: Subscriber, cut: Pin): WakeBinding => ({
  address: subscriber.address,
  session: subscriber.presence.session ?? "",
  runtime: subscriber.presence.runtime,
  installation: subscriber.presence.installation ?? "",
  incarnation: cut.incarnation,
  run: runOf(subscriber),
});

export interface DeliveryOptions<E> {
  readonly accepts?: (subscriber: Subscriber) => boolean;
  readonly idle?: (
    subscriber: Subscriber,
    binding: WakeBinding,
    unchanged: () => boolean
  ) => Effect.Effect<void, E>;
}

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  value === undefined ? {} : { [key]: value };

/** Each pass rechecks the local holder and its mailbox under the shared address permit.
 * Only a complete, eligible slice reaches the callback. Suppression never counts as idle. */
export function makeDelivery(
  {
    local,
    permits,
    mailboxBasis,
    wholeRead,
    rememberEmpty,
    eligibleOf,
    cover,
    watchHolding,
  }: WakeAccess,
  ledger: MailboxReader & Pick<Ledger["Service"], "mailboxRouteSubjectsAt" | "presenceAt">,
  {
    pendingStart,
    nativeCommitMatches,
    confirmNativeCut,
  }: Pick<
    ReturnType<typeof makeMailboxAccess>["delivery"],
    "pendingStart" | "nativeCommitMatches" | "confirmNativeCut"
  >
) {
  // Retain only routing proof for the current native cut across all addresses.
  // Eligibility and queue coverage still run on every pass.
  const wakeProofs = new Map<string, Uint8Array>();
  let proofCut: string | undefined;
  let proofBytes = 0;
  const advancing =
    ledger.mailboxRouteSubjectsAt === undefined
      ? undefined
      : advancingWakeReader(
          ledger,
          ledger.mailboxRouteSubjectsAt,
          nativeCommitMatches,
          MAX_NATIVE_WAKE_PROOF_BYTES
        );
  const wakeEntries = (basis: MailboxBasis) =>
    Effect.gen(function* () {
      if (advancing !== undefined) return yield* advancing(basis, hintBasis(basis));
      const { cut, subscriber } = basis;
      const start = yield* pendingStart(basis);
      const native = ledger.nativeCommitFor?.(cut);
      const key =
        native === undefined ? undefined : JSON.stringify([cut.incarnation, cut.head, native]);
      if (key !== proofCut) {
        wakeProofs.clear();
        proofBytes = 0;
        proofCut = key;
      }
      const readKey = JSON.stringify([subscriber.address, hintBasis(basis), start]);
      const previous = wakeProofs.get(readKey);
      if (previous !== undefined) {
        return JSON.parse(new TextDecoder().decode(previous)) as ReadonlyArray<
          DeliveryEntry<WakeMessage>
        >;
      }
      const entries = yield* wholeRead(basis, start);
      const routing: ReadonlyArray<DeliveryEntry<WakeMessage>> = entries.map(
        ({ end, message: { id, ts, to, pierce } }) => ({
          end,
          message: { id, ts, to, ...optional("pierce", pierce) },
        })
      );
      if (native !== undefined && routing.length > 0 && proofBytes < MAX_NATIVE_WAKE_PROOF_BYTES) {
        const keyBytes = Buffer.byteLength(readKey, "utf8");
        const encoded = encodeProof(routing, MAX_NATIVE_WAKE_PROOF_BYTES - keyBytes - proofBytes);
        if (
          encoded !== undefined &&
          (yield* nativeCommitMatches(cut, native)) &&
          key === proofCut &&
          !wakeProofs.has(readKey) &&
          proofBytes + keyBytes + encoded.byteLength <= MAX_NATIVE_WAKE_PROOF_BYTES
        ) {
          wakeProofs.set(readKey, encoded);
          proofBytes += keyBytes + encoded.byteLength;
        }
      }
      return routing;
    }).pipe(Effect.withSpan("Bus.wakeEntries"));

  const deliverWith =
    <M extends WakeMessage>(
      read: (basis: MailboxBasis) => Effect.Effect<ReadonlyArray<DeliveryEntry<M>>, LedgerError>,
      confirm: (cut: Pin) => Effect.Effect<void, LedgerError> = () => Effect.void,
      shareEmpty = true
    ) =>
    <A, E, E2 = never>(
      address: string,
      nudge: (
        pending: Pending<M>,
        coverageSince: CoverageSince,
        binding: WakeBinding,
        unchanged: () => boolean
      ) => Effect.Effect<A, E>,
      { accepts, idle }: DeliveryOptions<E2> = {}
    ) =>
      Effect.gen(function* () {
        // Discovery is not authority: membership, position and mail are all read at this cut.
        const { entries: presence, cut } = yield* ledger.presenceAt();
        const subscriber = latestPresences(presence).get(address);
        if (
          subscriber?.presence.status !== "joined" ||
          !local(subscriber) ||
          accepts?.(subscriber) === false
        ) {
          return undefined;
        }
        const basis = yield* mailboxBasis(subscriber, cut);
        const entries = yield* read(basis);
        if (entries.length > 0) {
          const eligible = yield* eligibleOf(subscriber, entries, cut);
          yield* confirm(cut);
          if (eligible.length > 0) {
            const pending = {
              subscriber,
              messages: eligible,
              unread: entries.map((entry) => entry.message.id),
              cursor: basis.position,
            };
            return yield* nudge(
              pending,
              (previous) => cover(previous, pending),
              wakeBinding(subscriber, cut),
              watchHolding(address)
            );
          }
          // Suppressed: nothing wakes it, and its unread mail stays unread and unacknowledged.
          return undefined;
        }
        yield* confirm(cut);
        if (shareEmpty) yield* rememberEmpty(basis);
        if (idle !== undefined)
          yield* idle(subscriber, wakeBinding(subscriber, cut), watchHolding(address));
        return undefined;
      }).pipe(permits.exclusive(address), Effect.withSpan("Bus.deliver"));
  const deliver = deliverWith(wholeRead);
  const deliverWake = deliverWith(wakeEntries, confirmNativeCut, advancing === undefined);
  const deliverClaude: typeof deliverWake =
    advancing === undefined
      ? deliver
      : (address, nudge, options) =>
          deliverWake(address, nudge, options).pipe(
            Effect.provideService(NativePresenceRead, true)
          );

  return { deliver, deliverWake, deliverClaude };
}
export type NativeDelivery = ReturnType<typeof makeDelivery>;
