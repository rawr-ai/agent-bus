import { Effect } from "effect";
import { LedgerError, type Message, type Subscriber } from "./domain.ts";
import { HISTORY_DEADLINE, MAILBOX_WINDOW } from "./history-windows.ts";
import {
  type Entry,
  type Ledger,
  type MailboxWindow,
  messageIri,
  type NativeIndex,
  validEntryId,
} from "./Ledger.ts";
import { incompleteMailbox, readMailboxEvidence } from "./mailbox-read.ts";
import type { Pin } from "./Query.ts";

type Route = {
  readonly end: number;
  readonly message: Pick<Message, "id" | "ts" | "to" | "pierce">;
};
type Basis = {
  readonly subscriber: Subscriber;
  readonly cut: Pin;
  readonly position: number;
};
type Proof = {
  readonly basis: string;
  readonly head: number;
  readonly commit: string;
  readonly index: NativeIndex;
  readonly empty: boolean;
  /** Greatest typed subject in the complete windows we can skip. */
  readonly upper: string | undefined;
  readonly routes: Uint8Array;
  readonly bytes: number;
};

const encodeProof = (routing: ReadonlyArray<Route>, budget: number) => {
  const parts: string[] = [];
  let bytes = 2;
  for (const entry of routing) {
    const part = JSON.stringify(entry);
    bytes += Buffer.byteLength(part, "utf8") + (parts.length === 0 ? 0 : 1);
    if (bytes > budget) return undefined;
    parts.push(part);
  }
  return new TextEncoder().encode(`[${parts.join(",")}]`);
};

const canonical = (subject: string) => {
  const id = subject.slice(messageIri("").length);
  return validEntryId(id) && subject === messageIri(id);
};
const decode = (proof: Proof) => JSON.parse(new TextDecoder().decode(proof.routes)) as Array<Route>;
const closedThrough = (position: number, head: number) =>
  position + Math.floor((head - position) / MAILBOX_WINDOW) * MAILBOX_WINDOW;
export const routing = ({ end, message: { id, ts, to, pierce } }: Entry): Route => ({
  end,
  message: { id, ts, to, ...(pierce === undefined ? {} : { pierce }) },
});

/** One serving process, one explicitly unrestricted provider. The address lock serializes
 * updates for each inbox. Everything retained here is lost on restart. */
export const advancingWakeReader = (
  ledger: Ledger["Service"],
  changes: NonNullable<Ledger["Service"]["mailboxRouteSubjectsAt"]>,
  matches: (cut: Pin, expected: string) => Effect.Effect<boolean>,
  budget: number
) => {
  const proofs = new Map<string, Proof>();
  let retained = 0;
  const forget = (address: string) => {
    const old = proofs.get(address);
    if (old === undefined) return;
    retained -= old.bytes;
    proofs.delete(address);
  };
  const retain = (
    address: string,
    proof: Omit<Proof, "routes" | "bytes" | "empty">,
    entries: ReadonlyArray<Route>
  ) => {
    const empty = entries.length === 0;
    const overhead = Buffer.byteLength(JSON.stringify([address, proof, empty]));
    const routes = encodeProof(entries, budget - overhead);
    // No yield between removal, accounting and replacement across concurrent inboxes.
    forget(address);
    if (routes === undefined || overhead + routes.byteLength > budget) return;
    const bytes = overhead + routes.byteLength;
    while (retained + bytes > budget) {
      const oldest = proofs.keys().next();
      if (oldest.done) break;
      forget(oldest.value);
    }
    proofs.set(address, { ...proof, empty, routes, bytes });
    retained += bytes;
  };

  const changed = () =>
    new LedgerError({
      message: "The native commit changed or could not be confirmed. Nothing was delivered.",
    });

  // A wake needs only routes. A read can use that same proof only for an empty interval.
  // In particular, an inactive subscriber can have unread mail even when nothing wakes it.
  const scan = ({ subscriber, cut, position }: Basis, key: string, mode: "wake" | "read") =>
    Effect.gen(function* () {
      const { address } = subscriber;
      const commit = ledger.nativeCommitFor?.(cut);
      const index = ledger.nativeIndexFor?.(cut);
      const basis = JSON.stringify([position, key]);
      const old = proofs.get(address);
      const prior =
        old?.basis === basis &&
        commit !== undefined &&
        index !== undefined &&
        (mode === "wake" || old.empty) &&
        (index.through > old.index.through ||
          (index.through === old.index.through && index.id === old.index.id)) &&
        (cut.head > old.head || (cut.head === old.head && commit === old.commit))
          ? old
          : undefined;
      // A failed fresh read must not leave a disqualified proof available to the next visit.
      if (prior === undefined) forget(address);
      if (prior !== undefined && prior.head === cut.head && prior.index.through === prior.head) {
        proofs.delete(address);
        proofs.set(address, prior);
        if (mode === "read" && !(yield* matches(cut, prior.commit))) {
          forget(address);
          return yield* changed();
        }
        return { prefix: decode(prior), entries: [] as Array<Entry>, damage: undefined };
      }

      // Only complete original windows covered at acquisition can be skipped. Recheck the
      // open window and guard every change since coverage, even at an unchanged commit.
      let from = position;
      let prefix: Array<Route> = [];
      let upper: string | undefined = "";
      let window: MailboxWindow | undefined;
      if (
        prior !== undefined &&
        prior.upper !== undefined &&
        prior.index.through - position >= MAILBOX_WINDOW &&
        cut.head - prior.index.through <= MAILBOX_WINDOW &&
        (yield* matches({ incarnation: cut.incarnation, head: prior.head }, prior.commit))
      ) {
        const boundary = closedThrough(position, prior.index.through);
        const tail =
          cut.head - boundary <= MAILBOX_WINDOW && ledger.mailboxWindowAt !== undefined
            ? yield* ledger.mailboxWindowAt(boundary, cut, prior.index.through)
            : undefined;
        // Separate requests can straddle publication. Only split the guard from the tail
        // when the entire cut was already covered at acquisition.
        const subjects =
          tail !== undefined
            ? tail.changed
            : index?.through === cut.head
              ? yield* changes(prior.index.through, cut)
              : undefined;
        const high = prior.upper;
        // A different URN namespace cannot name a retained, canonical message subject.
        if (
          subjects?.every((s) =>
            canonical(s) ? s > high : s.startsWith("urn:") && !s.startsWith(messageIri(""))
          )
        ) {
          from = boundary;
          prefix = decode(prior).filter((entry) => entry.end <= from);
          upper = high;
          window = tail;
        }
      }
      if (from === position) {
        forget(address);
        if (
          cut.head > from &&
          cut.head - from <= MAILBOX_WINDOW &&
          ledger.mailboxWindowAt !== undefined
        )
          window = yield* ledger.mailboxWindowAt(from, cut);
      }
      const closed = closedThrough(position, Math.max(position, index?.through ?? 0));
      const signed = index !== undefined && (index.through === cut.head || closed > position);
      const skipped = from > position;
      let evidence = yield* readMailboxEvidence(ledger, from, cut, subscriber, { window, signed });
      // Route checks cannot rule out a carrier retraction on a closed subject. A borrowed
      // or unsigned tail cannot establish its absence either.
      if (skipped && !evidence.reusable) {
        forget(address);
        prefix = [];
        upper = "";
        evidence = yield* readMailboxEvidence(ledger, position, cut, subscriber);
      }
      const { entries, damage, typed, reusable } = evidence;
      const current = ledger.nativeIndexFor?.(cut);
      const stable =
        index !== undefined && current?.through === index.through && current.id === index.id;
      if (skipped && !stable) {
        forget(address);
        return yield* changed();
      }
      const keep =
        signed &&
        stable &&
        reusable &&
        damage === undefined &&
        (mode === "wake" || entries.length === 0);
      if (commit !== undefined && (mode === "wake" || skipped || keep)) {
        if (!(yield* matches(cut, commit))) {
          forget(address);
          return yield* changed();
        }
      }
      if (keep && commit !== undefined && index !== undefined) {
        // An unrelated sibling in a closed window can still reveal a damaged group.
        for (const { subject, end } of typed) {
          if (end > closed) continue;
          if (!canonical(subject)) {
            upper = undefined;
            break;
          }
          if (subject > upper) upper = subject;
        }
        const routes = prefix.slice();
        for (const entry of entries) {
          if (index.through === cut.head || entry.end <= closed) routes.push(routing(entry));
        }
        retain(address, { basis, head: cut.head, commit, index, upper }, routes);
      } else {
        forget(address);
      }
      return { prefix, entries, damage };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (ledger.nativeIndexFor?.(cut) === undefined) forget(subscriber.address);
        })
      ),
      Effect.timeoutOrElse({
        duration: HISTORY_DEADLINE,
        orElse: () => Effect.fail(new LedgerError({ message: "Fluree request timed out." })),
      })
    );

  return {
    wake: (basis: Basis, key: string) =>
      Effect.gen(function* () {
        const { prefix, entries, damage } = yield* scan(basis, key, "wake");
        if (damage !== undefined) return yield* incompleteMailbox(damage);
        return [...prefix, ...entries.map(routing)];
      }),
    pending: (basis: Basis, key: string) =>
      scan(basis, key, "read").pipe(Effect.map(({ entries, damage }) => ({ entries, damage }))),
  };
};
