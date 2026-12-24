import type { AddressPermits } from "@agent-bus/coordination/contract";
import type { Message } from "@agent-bus/protocol/messages";
import { Effect, Option } from "effect";
import type { Ledger } from "../../../../../../src/Ledger.ts";
import type { Pin } from "../../../../../../src/Query.ts";
import type { WakeCoverage } from "../../../../../../src/wake-observation.ts";
import type { makeMailboxAccess } from "./mailbox-access";
import type { Ownership } from "./ownership";
import type { StandingPolicy } from "./standing";
import type { Subscriber } from "./subscriptions";

type Coverage = Pick<WakeCoverage, "rung" | "cursor">;
type WakeMessage = Pick<Message, "id" | "to" | "pierce">;
type DeliveryEntry<M> = { readonly end: number; readonly message: M };

/**
 * Whether a wake's eligible mail is news against what an earlier wake of the same join rang for,
 * and the coverage it moves to. News is eligible mail not yet rung for, or a read since: a partial
 * read rings again. Held-back mail becoming eligible rings once; suppression shrinking the
 * eligible set never rings, and mail rung for doesn't ring again when it becomes eligible again.
 * Coverage keeps only unread mail, so it stays bounded by the unread mail.
 */
const cover = (
  covered: Coverage | undefined,
  {
    messages,
    unread,
    cursor,
  }: {
    readonly messages: ReadonlyArray<Pick<Message, "id">>;
    readonly unread: ReadonlyArray<string>;
    readonly cursor: number;
  }
): { readonly news: boolean; readonly coverage: Coverage } => {
  const rung = new Set(covered?.rung);
  const news =
    covered === undefined ||
    covered.cursor !== cursor ||
    messages.some((message) => !rung.has(message.id));
  const still = new Set(unread);
  for (const message of messages) rung.add(message.id);
  return {
    news,
    coverage: { rung: [...rung].filter((id) => still.has(id)), cursor },
  };
};

/** The observer and both deliverers use the same rules. Only deliverers hold wake marks. */
export function makeWakeAccess(
  { ownedIn, local, noSession }: Pick<Ownership, "ownedIn" | "local" | "noSession">,
  standing: StandingPolicy,
  ledger: Pick<Ledger["Service"], "presenceAt" | "changes">,
  permits: Pick<AddressPermits, "exclusive">,
  {
    mailboxBasis,
    wholeRead,
    rememberEmpty,
  }: Pick<
    ReturnType<typeof makeMailboxAccess>["delivery"],
    "mailboxBasis" | "wholeRead" | "rememberEmpty"
  >
) {
  /**
   * The wake law (docs/frames/reachable-inactivity.md): direct mail always wakes, and
   * reactivates by being direct mail after the anchor; a pierce wakes without reactivating;
   * otherwise mail wakes an active or unknown address through an unmuted ambient route.
   * Activity is read at the slice's cut, only when some mail is ambient. Direct and pierced
   * mail needs no standing, so a standing that can't be read leaves only that mail eligible;
   * with none, the pass fails, as an unreadable entry does. Either way the ambient mail stays
   * unread until the ledger can be read again.
   */
  const eligibleOf = <M extends WakeMessage>(
    subscriber: Subscriber,
    entries: ReadonlyArray<DeliveryEntry<M>>,
    cut: Pin
  ) =>
    Effect.gen(function* () {
      const { address } = subscriber;
      const reaches = (message: WakeMessage) =>
        message.to.includes(address) || (message.pierce ?? []).includes(address);
      const all = entries.map((entry) => entry.message);
      const direct = all.filter(reaches);
      if (direct.length === all.length) return all;
      const read =
        direct.length === 0
          ? Option.some(yield* standing.standingAt(address, cut.head, cut))
          : yield* Effect.option(standing.standingAt(address, cut.head, cut));
      if (Option.isNone(read)) return direct;
      const allowsAmbient = standing.ambientPass();
      const eligible: Array<M> = [];
      for (const { message, end } of entries) {
        if (reaches(message) || (yield* allowsAmbient(read.value, subscriber, message, end))) {
          eligible.push(message);
        }
      }
      return eligible;
    });

  return {
    ownedIn,
    local,
    noSession,
    ledger,
    permits,
    mailboxBasis,
    wholeRead,
    rememberEmpty,
    eligibleOf,
    cover,
  };
}

export type WakeAccess = ReturnType<typeof makeWakeAccess>;
