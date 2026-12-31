import { LedgerError, NotJoined, NotOwner, PresenceConflict } from "@agent-bus/protocol/errors";
import { validSession } from "@agent-bus/protocol/identity";
import type { Ledger } from "@agent-bus/store/contract";
import type { MailboxUnresolved } from "@agent-bus/store/mailbox";
import { Clock, Effect } from "effect";
import { latestPresences, type Subscriber } from "./subscriptions";

const sessionHelp =
  "Pass your runtime's own session id as `session` ($CODEX_THREAD_ID or $CLAUDE_CODE_SESSION_ID from your Codex/Claude Code shell, or your own conversation or session id for other clients, never another session's).";

/** What this machine's bus has seen of an address's owner, for telling a live holder from a dead one. */
export interface Seen {
  last?: string;
  waits: number;
}

/** Waits and hooks belong to one station. A change from any station invalidates a borrow. */
export function makeOwnership(
  installation: string,
  ledger: Pick<Ledger["Service"], "presenceAt">,
  resident = { installation, holdings: new Map<string, symbol>() }
) {
  const now = Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString());

  /** Each address's latest presence, joined or left. */
  const latest = Effect.map(ledger.presenceAt(), (read) => latestPresences(read.entries));

  const peers = Effect.map(latest, (all) =>
    Array.from(all.values()).filter((peer) => peer.presence.status === "joined")
  ).pipe(Effect.withSpan("Bus.peers"));

  const { holdings } = resident;
  const local = (peer: Subscriber) => peer.presence.installation === installation;
  const localPeers = Effect.map(peers, (all) => all.filter(local));

  /** Sessions whose wake hook has called this bus since it started. */
  const hooked = new Set<string>();

  const seenBy = new Map<string, Seen>();
  const seenOf = (address: string) => {
    let seen = seenBy.get(address);
    if (seen === undefined) {
      seen = { waits: 0 };
      seenBy.set(address, seen);
    }
    return seen;
  };
  const touch = (address: string) =>
    Effect.map(now, (ts) => {
      seenOf(address).last = ts;
    });

  /** A call from a session that doesn't own the address, refused before it changes anything. */
  const notOwner = (holder: Subscriber) =>
    new NotOwner({
      address: holder.address,
      message: `${holder.address} belongs to another session; nothing was changed. If you joined it earlier, it has since been taken over or your session id changed (after /clear or a fork): join an address specific to this session.`,
    });

  const noSession = (address: string) => new NotOwner({ address, message: sessionHelp });

  /** The address's current subscriber, when `session` owns it. */
  const ownedIn = (
    all: ReadonlyMap<string, Subscriber>,
    address: string,
    session: string | undefined
  ) =>
    Effect.gen(function* () {
      if (!validSession(session)) return yield* noSession(address);
      const subscriber = all.get(address);
      if (subscriber === undefined || subscriber.presence.status !== "joined") {
        return yield* new NotJoined({
          address,
          message: `${address} has not joined the bus; join first.`,
        });
      }
      if (subscriber.presence.session !== session) return yield* notOwner(subscriber);
      return subscriber;
    });
  const owned = Effect.fn("Bus.owned")(function* (address: string, session: string | undefined) {
    // The conditional update must use the very cut at which the session was authorized.
    const { entries, cut } = yield* ledger.presenceAt();
    const subscriber = yield* ownedIn(latestPresences(entries), address, session);
    yield* touch(address);
    return { subscriber, cut };
  });

  const conflict = (address: string) =>
    new PresenceConflict({
      address,
      message: `${address} changed while this call was deciding, so nothing was written. Call again: the bus will decide against the address's current state.`,
    });

  const unresolvedMailbox = (reason: MailboxUnresolved["reason"]) =>
    new LedgerError({
      message: `This mailbox position is unresolved (${reason}); ask the operator to reconcile the import. Do not rejoin or replay. Nothing was changed.`,
    });

  return {
    installation,
    now,
    peers,
    localPeers,
    local,
    // Direct scheduling feeds the resident reconciler regardless of which station published.
    onResident: (peer: Subscriber) => peer.presence.installation === resident.installation,
    ownedIn,
    owned,
    noSession,
    touch,
    conflict,
    unresolvedMailbox,
    observations: (address: string): Readonly<Seen> => seenOf(address),
    // A default borrow can outlive the address permit. Invalidate before a possible
    // presence write, including one whose outcome the ledger cannot confirm.
    invalidateHolding: (address: string) => {
      holdings.set(address, Symbol());
    },
    watchHolding: (address: string) => {
      const membership = holdings.get(address);
      return () => holdings.get(address) === membership;
    },
    changeWaits: (address: string, delta: 1 | -1) => {
      seenOf(address).waits += delta;
    },
    recordHook: (session: string) => {
      hooked.add(session);
    },
    hasHook: (session: string) => hooked.has(session),
  };
}
export type Ownership = ReturnType<typeof makeOwnership>;
