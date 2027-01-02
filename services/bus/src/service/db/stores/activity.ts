import { LedgerError } from "@agent-bus/protocol/errors";
import type {
  ActivitySource,
  GuardedSource,
  Ledger,
  Pin,
  PresenceRead,
} from "@agent-bus/store/contract";
import { Effect, Latch, Option } from "effect";
import {
  directAt,
  type LocatedPresence,
  logAt,
  PRESENCE_NODES,
  presencesOf,
} from "../../model/policy/activity-read";
import {
  datedPresences,
  orderedActivity,
  unchangedActivity,
} from "../../model/policy/native-activity";
import { NativePresenceRead } from "../../model/policy/native-activity.ts";
import type { Transition } from "./ownership";

const iri = (value: string) => ({ "@type": "@id", "@value": value });

// Limit eligibility by the size of the presence response on the wire. The original
// budget still applies to the pair. Validated rows are acyclic schema values, including
// Message, Presence and Origin instances. Freeze their fields without losing prototypes.
const MAX_DECODED_PRESENCE_BYTES = 2 * 1024 * 1024;
const freezeWitness = (value: unknown): void => {
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) freezeWitness(child);
  Object.freeze(value);
};

// Pin identity ties the transition map and permission to use a witness to one read.
export const makeActivityStore = (
  source: ActivitySource,
  { instance, incarnation: guardedIncarnation }: Pick<GuardedSource, "instance" | "incarnation">
) => {
  const { tip: guardedTip, bounded, showCommit, checkedCommitAt, decodeJsonBody } = source;
  const witnesses = new WeakMap<Pin, ReadonlyArray<LocatedPresence>>();
  const witnessesAt = (cut: Pin, subjects: readonly string[]) => {
    const warm = witnesses.get(cut);
    if (warm !== undefined) return Effect.succeed(warm);
    // Reconstructed pins have no object-bound witnesses. Validate only the requested subjects.
    return source
      .presence("presence_witness", cut.head, {
        ...PRESENCE_NODES,
        values: [["?m"], subjects.map((subject) => [iri(subject)])],
      })
      .pipe(Effect.flatMap((response) => presencesOf(response, cut.head)));
  };
  const replaced = () =>
    new LedgerError({
      message: "The ledger was replaced while this call read it; nothing was written. Call again.",
    });

  /**
   * Presence at one cut, under the activity log's law (`presencesOf`): every typed presence
   * node must hold one entry and one id that agree, and an entry that holds a session must
   * also be the node its id names, recorded under its own sender. The guard keys on that
   * sender, so a node it could miss, or one the activity relation refuses, fails the read
   * rather than letting an ownership decision rest on a standing that read can't establish.
   */
  const transitions = new WeakMap<Pin, Map<string, Transition>>();
  const nativeCommits = new WeakMap<Pin, string>();
  const activityWitnesses = new WeakMap<Pin, ReadonlyArray<LocatedPresence>>();
  interface NativeActivity {
    readonly commit: string;
    readonly head: number;
    readonly bytes: ArrayBuffer;
    decoded?: ReadonlyArray<LocatedPresence> | undefined;
    transferable: boolean;
    commands?: Uint8Array;
  }
  let previousPresence: NativeActivity | undefined;
  // A cold read can finish after another address has already admitted the next pair.
  // Use a separate ticket so keeping it never retains a pin's decoded witnesses.
  let latestPresenceRead: { commit: string; ready: Latch.Latch } | undefined;
  const confirmedPresenceCut = (cut: Pin, commit: string) =>
    checkedCommitAt(cut).pipe(
      Effect.map((actual) => actual.id === commit),
      Effect.orElseSucceed(() => false)
    );
  const nativePresence = (cut: Pin, commit: string) =>
    Effect.gen(function* () {
      // A cold miss waits only for the first overlapping attempt at this commit.
      // Its scope opens the latch even on failure. Everyone rechecks their own cut.
      const ready = yield* Effect.acquireRelease(Latch.make(), (latch) => latch.open);
      const ticket =
        latestPresenceRead?.commit === commit && !latestPresenceRead.ready.isOpen()
          ? latestPresenceRead
          : { commit, ready };
      latestPresenceRead = ticket;
      if (ticket.ready !== ready && previousPresence?.commit !== commit) yield* ticket.ready.await;
      const cached = previousPresence;
      if (cached?.commit === commit && cached.head === cut.head) {
        // presenceAt checks genesis before reading the tip and again after decoding.
        // Inside that pair, independently resolve the observed height on every reuse.
        const shown = yield* Effect.option(showCommit(cut.head));
        if (Option.isSome(shown) && shown.value.id === commit) {
          const response = cached.decoded ? undefined : yield* decodeJsonBody(cached.bytes);
          return { response, bytes: cached.bytes, same: cached, alreadyConfirmed: true, ticket };
        }
      }
      if (cached?.transferable && cached.commands !== undefined && cut.head === cached.head + 1) {
        const shown = yield* Effect.option(checkedCommitAt(cut));
        if (Option.isSome(shown) && shown.value.id === commit && previousPresence === cached) {
          const response = yield* decodeJsonBody(cached.bytes);
          if (
            latestPresenceRead === ticket &&
            previousPresence === cached &&
            unchangedActivity(shown.value.raw, cached.commit, response)
          ) {
            // A late command response may populate H only while its original slot owns H.
            previousPresence = { ...cached, head: cut.head, commit, decoded: undefined };
            return {
              response,
              bytes: cached.bytes,
              same: undefined,
              alreadyConfirmed: true,
              ticket,
            };
          }
        }
      }
      if (latestPresenceRead === ticket && previousPresence === cached)
        previousPresence = undefined;
      const fresh = yield* source.nativePresence(commit, cut.head, PRESENCE_NODES);
      if (Option.isSome(fresh))
        return { ...fresh.value, same: undefined, alreadyConfirmed: false, ticket };
    });
  const presenceAt = (at?: number) =>
    bounded(
      Effect.gen(function* () {
        const id = yield* guardedIncarnation;
        if (id !== instance) return yield* replaced();
        const { head, nativeCommit } =
          at === undefined ? yield* guardedTip : { head: at, nativeCommit: undefined };
        const cut = { head, incarnation: id };
        const native =
          nativeCommit !== undefined && (yield* NativePresenceRead)
            ? yield* nativePresence(cut, nativeCommit)
            : undefined;
        // Both reads are complete or fail. Only the optional retained witness has a byte cap.
        const response = native
          ? native.response
          : yield* source.presence("presence", head, PRESENCE_NODES);
        const slot = native?.same;
        const read = slot?.decoded ?? (yield* presencesOf(response, head));
        const entries = read.map((entry) => entry.message);
        if ((yield* guardedIncarnation) !== id) return yield* replaced();
        witnesses.set(cut, read);
        if (nativeCommit !== undefined) nativeCommits.set(cut, nativeCommit);
        const latest = new Map<string, Transition>();
        for (const { t, message } of read) {
          const prior = latest.get(message.from);
          if (prior?.t === t)
            return yield* new LedgerError({
              message: "Ambiguous address transitions in one ledger commit.",
            });
          latest.set(message.from, { id: message.id, previous: prior?.id ?? null, t, message });
        }
        transitions.set(cut, latest);
        if (
          nativeCommit !== undefined &&
          native !== undefined &&
          native.bytes.byteLength <= source.retainedBytes &&
          (native.alreadyConfirmed || (yield* confirmedPresenceCut(cut, nativeCommit)))
        ) {
          activityWitnesses.set(cut, read);
          if (
            !native.alreadyConfirmed &&
            latestPresenceRead === native.ticket &&
            previousPresence === undefined &&
            read.every(({ message }) => message.kind === "presence")
          ) {
            previousPresence = {
              commit: nativeCommit,
              head,
              bytes: native.bytes,
              transferable: source.reuseUnchanged && datedPresences(response, head),
            };
          }
          // Pay for deep freezing only on a repeat. Advancing heads still use the
          // original bytes and the full command and successor checks.
          if (
            slot !== undefined &&
            previousPresence === slot &&
            slot.decoded === undefined &&
            slot.bytes.byteLength <= MAX_DECODED_PRESENCE_BYTES
          ) {
            freezeWitness(read);
            slot.decoded = read;
          } else if (source.reuseUnchanged && slot?.decoded !== read) {
            // orderedActivity uses message.from to rule out tied commands.
            for (const { message } of read) Object.freeze(message);
          }
        }
        return { entries, cut } satisfies PresenceRead;
      }).pipe(Effect.scoped)
    ).pipe(Effect.withSpan("Ledger.presenceAt"));

  const transition = (address: string, basis: Pin) =>
    Effect.gen(function* () {
      let map = transitions.get(basis);
      if (!map) {
        const read = yield* presenceAt(basis.head);
        if (read.cut.incarnation !== basis.incarnation) return yield* replaced();
        map = transitions.get(read.cut);
      }
      if (!map) return yield* replaced();
      return map.get(address);
    });

  const activityLog = Effect.fn("Ledger.log")(function* (t: number, presenceCut?: Pin) {
    const cut = presenceCut?.head === t ? presenceCut : undefined;
    const witness = cut === undefined ? undefined : activityWitnesses.get(cut);
    const commit = cut === undefined ? undefined : nativeCommits.get(cut);
    const memo = previousPresence;
    if (witness === undefined || memo === undefined || memo.commit !== commit) {
      return yield* logAt({ jsonld: source.log }, t, witness);
    }
    const retained = memo.commands;
    let candidate: Uint8Array | undefined;
    const nativeGateway = {
      jsonld: (_t: number, body: Record<string, unknown>) =>
        retained === undefined
          ? source.nativeCommands(memo.commit, t, body, (bytes) => {
              if (memo.bytes.byteLength + bytes.byteLength <= source.retainedBytes) {
                candidate = bytes;
              }
            })
          : decodeJsonBody(retained),
    };
    const log = yield* logAt(nativeGateway, t, witness);
    // Admit only after the whole command relation validated and its presence still owns the slot.
    if (candidate !== undefined && previousPresence === memo) {
      memo.commands = candidate;
      memo.transferable = memo.transferable && orderedActivity(log, t);
    }
    return log;
  });

  const direct: Ledger["Service"]["direct"] = (address, after, upTo) =>
    directAt({ jsonld: source.direct }, address, after, upTo).pipe(
      Effect.withSpan("Ledger.direct")
    );
  return {
    witnessesAt,
    transition,
    presenceAt,
    nativeCommitFor: (pin: Pin) => nativeCommits.get(pin),
    log: activityLog,
    direct,
  };
};
