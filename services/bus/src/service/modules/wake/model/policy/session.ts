import type { Woken as WakeResult } from "@agent-bus/protocol/commands";
import { validSession } from "@agent-bus/protocol/identity";
import type { Ledger } from "@agent-bus/store/contract";
import { Deferred, Duration, Effect, Exit, Option, Stream } from "effect";
import type { Ownership } from "../../../../model/policy";
import { NativePresenceRead } from "../../../../model/policy/native-activity.ts";
import { type Subscriber } from "../../../../model/policy/subscriptions";
import type { Coverage, NativeDelivery } from "./delivery";

type Woken = typeof WakeResult.Type;

/** What an address's owner was last woken for: its join, and the mail that wake covered. */
export interface Mark {
  readonly joinId: string;
  readonly coverage: Coverage;
}

/** An address's mark as a wake read it under the address's lock, and the mark it would move to. */
export interface Moved {
  readonly address: string;
  readonly previous: Mark | undefined;
  readonly mark: Mark;
  /** Whether the mail is news against `previous` (see `cover`). */
  readonly news: boolean;
}

const canMove = (woken: ReadonlyMap<string, Mark>, read: Moved, fresh: boolean) =>
  (fresh || read.news) && woken.get(read.address) === read.previous;

/**
 * Moves the marks a wake read, in one step, and returns their addresses. It
 * skips a mark another wake has moved since it was read (the new owner's,
 * after a takeover), and, unless fresh, one already at the unread mail read.
 * Each move is added to `moved`, so a result that is never returned can be undone.
 */
export const commitMarks = (
  woken: Map<string, Mark>,
  found: ReadonlyArray<Moved>,
  moved: Array<Moved>,
  fresh = false
): Array<string> => {
  const addresses: Array<string> = [];
  for (const read of found) {
    if (!canMove(woken, read, fresh)) continue;
    const { address, mark } = read;
    moved.push(read);
    woken.set(address, mark);
    addresses.push(address);
  }
  return addresses;
};

/** Puts back the marks a wake moved but didn't return, unless another wake has moved them since. */
export const restoreMarks = (
  woken: Map<string, Mark>,
  moved: ReadonlyArray<Moved>,
  returned: ReadonlyArray<string>
) => {
  for (const { address, previous, mark } of moved) {
    if (returned.includes(address) || woken.get(address) !== mark) continue;
    if (previous === undefined) woken.delete(address);
    else woken.set(address, previous);
  }
};

/** A newer wait supersedes the previous call for this session. Marks belong to the writer. */
export function makeSessionWake(
  {
    localPeers,
    touch,
    changeWaits,
    recordHook,
    noSession,
  }: Pick<Ownership, "localPeers" | "touch" | "changeWaits" | "recordHook" | "noSession">,
  changes: Ledger["Service"]["changes"],
  deliverClaude: NativeDelivery["deliverClaude"]
) {
  /** Per address, the join and the unread mail (first to newest) its owner was last woken for. */
  const woken = new Map<string, Mark>();
  /** Each session's current wake wait; a newer one ends it. */
  const wakers = new Map<string, Deferred.Deferred<void>>();

  const empty = { found: [] as Moved[], owns: true };
  const superseded: Woken = { addresses: [], owns: true, superseded: true };

  /**
   * The session's addresses, joined from this machine as Claude, whose unread
   * mail isn't what they were last woken for. New mail, or a partial read,
   * changes it; a fresh compact hook can also ring for unchanged unread mail.
   * The reads, under each address's lock, can be interrupted, and an address
   * whose read fails is skipped for this pass, keeping its mark. The marks then
   * move in one step, only while this is still the session's wait. Each
   * address it covers counts as an open wait (`counted`), as a `bus_wait`
   * does, so a refused join can tell a live holder from a dead one.
   */
  const wakeable = (session: string, counted: Set<string>) =>
    Effect.gen(function* () {
      const eligible = (peer: Subscriber) =>
        peer.presence.runtime === "claude" && peer.presence.session === session;
      // Share only discovery. Each holder and its unread mail are checked anew under lock.
      const owned = (yield* localPeers.pipe(
        Effect.provideService(NativePresenceRead, true)
      )).filter(eligible);
      const found: Array<Moved> = [];
      for (const peer of owned) {
        yield* touch(peer.address);
        if (!counted.has(peer.address)) {
          counted.add(peer.address);
          changeWaits(peer.address, 1);
        }
        const unread = yield* deliverClaude(
          peer.address,
          (found, coverageSince) => {
            const { subscriber } = found;
            // The mark as it was under the lock: if it has moved by the commit (another
            // owner's wake, after a takeover), this reading is stale and is dropped.
            const previous = woken.get(subscriber.address);
            const { news, coverage } = coverageSince(
              previous?.joinId === subscriber.joinId ? previous.coverage : undefined
            );
            return Effect.succeed({
              address: subscriber.address,
              previous,
              mark: { joinId: subscriber.joinId, coverage },
              news,
            });
          },
          { accepts: eligible }
        ).pipe(
          // A join without an established mailbox, or a failing read,
          // leaves this address for a later pass rather than holding up the others.
          Effect.catchTags({
            NotJoined: (error) => Effect.as(skipped(peer.address, error), undefined),
            LedgerError: (error) => Effect.as(skipped(peer.address, error), undefined),
          })
        );
        if (unread !== undefined) found.push(unread);
      }
      return { found, owns: owned.length > 0 };
    });

  const skipped = (address: string, error: { readonly message: string }) =>
    Effect.logWarning(`Not waking ${address} this pass: ${error.message}`);

  const wake = (session: string | undefined, timeoutSeconds: number, fresh = false) =>
    Effect.gen(function* () {
      if (!validSession(session)) {
        return yield* noSession("");
      }
      recordHook(session);
      const mine = yield* Deferred.make<void>();
      const moved: Array<Moved> = [];
      const counted = new Set<string>();
      // A first look now, and one per change after; the changes are subscribed
      // alongside the first look, so mail landing during it isn't left to the poll.
      const watch = Stream.merge(Stream.succeed(undefined), changes).pipe(
        Stream.mapEffect(() => wakeable(session, counted)),
        Stream.filter(
          ({ found, owns }) =>
            !owns ||
            wakers.get(session) !== mine ||
            found.some((read) => canMove(woken, read, fresh))
        ),
        Stream.runHead,
        Effect.map(Option.getOrElse(() => empty))
      );
      return yield* Effect.acquireUseRelease(
        Effect.suspend(() => {
          const previous = wakers.get(session);
          wakers.set(session, mine);
          return previous === undefined ? Effect.void : Deferred.succeed(previous, undefined);
        }),
        () =>
          Effect.raceFirst(watch, Effect.as(Deferred.await(mine), empty)).pipe(
            Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
            // A replacement can start while the losing branch or change stream is closing.
            // Publish no provisional mark that its eventual cancellation could restore.
            Effect.map((result): Woken => {
              if (wakers.get(session) !== mine) return superseded;
              const { found, owns } = Option.getOrElse(result, () => empty);
              return {
                addresses: commitMarks(woken, found, moved, fresh),
                owns,
                superseded: false,
              };
            })
          ),
        (_, exit) =>
          Effect.sync(() => {
            if (wakers.get(session) === mine) wakers.delete(session);
            for (const address of counted) changeWaits(address, -1);
            // A mark moves only with the result that names it: undo those whose result was lost.
            restoreMarks(woken, moved, Exit.isSuccess(exit) ? exit.value.addresses : []);
          })
      );
    }).pipe(Effect.withSpan("Bus.wake"));

  return wake;
}
