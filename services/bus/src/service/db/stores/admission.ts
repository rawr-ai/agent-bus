import { LedgerError } from "@agent-bus/protocol/errors";
import { type Message } from "@agent-bus/protocol/messages";
import type {
  Admission,
  AdmissionMethods,
  GuardedSource,
  Ledger,
  Pin,
} from "@agent-bus/store/contract";
import { Effect, Option, Schema } from "effect";
import { messageIri, validEntryId } from "../../model/policy/entry-identity.ts";
import type { makeActivityStore } from "./activity";
import { dispatchWhere, makeDispatch } from "./dispatch";
import type { makeEntryStore } from "./entry";
import { makeMailboxReceipts } from "./mailbox-receipts";
import { encodeStorable, toGuardedNode, toNode } from "./message-entry";
import { makeOwnership, predecessor, successor, vacantSuccessor } from "./ownership";

type AdmissionFactory = (
  source: GuardedSource &
    Pick<ReturnType<typeof makeActivityStore>, "presenceAt" | "transition"> &
    Pick<ReturnType<typeof makeEntryStore>, "readEntryIfCurrent">
) => AdmissionMethods;

const Commits = Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)));
const replaced = () =>
  new LedgerError({
    message: "The ledger was replaced while this call read it; nothing was written. Call again.",
  });

/** Ownership proofs belong to this incarnation alone. Both kinds of admission
 * and the mailbox share the same successor slot and immutable entry proof. */
export const makeAdmission: AdmissionFactory = (source) => {
  const {
    bounded,
    checkEntryCut,
    guardedQuery,
    head: guardedHead,
    incarnation: guardedIncarnation,
    presenceAt,
    update,
  } = source;
  const ownership = makeOwnership(source.at, source.eraAt, source.transition);
  const { knownEntry, dispatchConditions, ...receipts } = makeMailboxReceipts({
    ownership,
    instance: source.instance,
    timeout: source.timeout,
    head: bounded(guardedHead),
    incarnation: bounded(guardedIncarnation),
    at: source.at,
    history: source.history,
    update,
  });
  // Every guarded append keeps the sender's original authority basis, even
  // if a different writer has already taken over the address.
  const appendGuarded: Ledger["Service"]["appendGuarded"] = (entry, basis, change) =>
    Effect.gen(function* () {
      if (entry.kind !== "message" || !validEntryId(entry.id))
        return yield* new LedgerError({ message: "Invalid guarded entry id." });
      const json = yield* encodeStorable(entry);
      const before = yield* bounded(checkEntryCut(1, basis));
      const slot = yield* bounded(ownership.prepare(entry.from, basis));
      const response = yield* Effect.option(
        update({
          where: [
            ...vacantSuccessor(slot),
            ...change.where,
            ["optional", { "@id": messageIri(entry.id), "?messagePredicate": "?messageObject" }],
            ["filter", "(not (bound ?messageObject))"],
          ],
          delete: change.delete,
          insert: [...change.insert, toGuardedNode(entry, json)],
        })
      );
      return Option.isSome(response) && response.value >= before ? response.value : undefined;
    });

  const append = Effect.fn("Ledger.append")(function* (message: Message) {
    if (message.kind === "presence") {
      const read = yield* presenceAt();
      const admission = yield* admitEntry(message, read.cut, "legacy");
      if (admission.status !== "ADMITTED")
        return yield* new LedgerError({
          message: "The presence append could not be confirmed.",
        });
      return;
    }
    const json = yield* encodeStorable(message);
    yield* source.insert(toNode(message, json));
  });

  /** The commit of the attempted entry at `head`, if it is there. */
  const attemptAt = (id: string, head: number) =>
    guardedQuery(head, {
      select: "?t",
      where: { "@id": messageIri(id), "bus:json": { "@value": "?json", "@t": "?t" } },
    }).pipe(
      Effect.flatMap((rows) =>
        Schema.decodeUnknownEffect(Commits)(rows).pipe(
          Effect.mapError(
            () => new LedgerError({ message: "Fluree returned an invalid response." })
          )
        )
      )
    );

  /**
   * The predecessor slot remains empty through sends; a presence consumes it atomically.
   * Read the result from the attempted entry, not the HTTP response. Fails only before sending.
   */
  const admitEntry = (entry: Message, basis: Pin, mode?: "legacy" | "keyed") =>
    Effect.gen(function* () {
      if (mode !== "legacy" && !validEntryId(entry.id)) {
        return yield* new LedgerError({ message: "Invalid guarded entry id." });
      }
      const json = yield* encodeStorable(entry);
      const node = toGuardedNode(entry, json);
      // Narrows, without closing, the window in which a replaced ledger takes the insert.
      if ((yield* bounded(guardedIncarnation)) !== basis.incarnation) return yield* replaced();
      const { slot, dispatch } =
        entry.kind === "presence"
          ? yield* ownership.preparePresence(entry.from, basis)
          : { slot: yield* ownership.prepare(entry.from, basis), dispatch: null };
      if (dispatch?.status === "OPEN") return { status: "REFUSED", cut: basis } satisfies Admission;
      const before = yield* bounded(guardedHead);
      if (before < basis.head) return yield* replaced();
      const current = { head: before, incarnation: basis.incarnation };
      const ready =
        before === basis.head ||
        Option.contains(yield* Effect.option(ownership.prepare(entry.from, current)), slot);
      const transaction = {
        where: [
          ...vacantSuccessor(slot),
          ...(entry.kind === "presence" ? dispatchWhere(entry.from, dispatch) : []),
          ["optional", { "@id": messageIri(entry.id), "?predicate": "?object" }],
          ["filter", "(not (bound ?object))"],
        ],
        insert:
          entry.kind === "presence"
            ? [{ ...node, ...predecessor(slot) }, successor(slot, entry.id)]
            : node,
      };
      // A failed or undecodable response says nothing about whether Fluree committed.
      const response = ready ? yield* Effect.option(update(transaction)) : Option.none();
      const acknowledged =
        Option.isSome(response) && response.value >= before && response.value > 0
          ? response.value
          : undefined;
      if (
        mode === "keyed" &&
        entry.kind === "message" &&
        acknowledged !== undefined &&
        acknowledged > basis.head
      ) {
        // A no-op can answer at a rival's commit. Earlier winners still require
        // the refusal ownership check. Never retry a failed observation here.
        const settled = yield* source.readEntryIfCurrent(entry.id, {
          head: acknowledged,
          incarnation: basis.incarnation,
        });
        if (settled !== undefined) {
          if (settled.status === "UNAVAILABLE" || settled.status === "MALFORMED")
            return { status: "UNKNOWN", settled } as const;
          const admitted = settled.status === "FOUND" && settled.t === acknowledged;
          return { status: admitted ? "ADMITTED" : "REFUSED", cut: settled.cut, settled } as const;
        }
      }
      return yield* bounded(
        Effect.gen(function* () {
          const id = yield* guardedIncarnation;
          if (id !== basis.incarnation) return { status: "UNKNOWN" } satisfies Admission;
          const answered = acknowledged !== undefined || !ready;
          const head = !ready ? before : (acknowledged ?? (yield* guardedHead));
          let commits: ReadonlyArray<number>;
          if (entry.kind === "presence") {
            const stored = yield* knownEntry(
              entry,
              json,
              { head, incarnation: id },
              { slot, after: basis.head }
            );
            if (stored.status === "MALFORMED") return { status: "UNKNOWN" } satisfies Admission;
            if (stored.status === "DIFFERENT") {
              return { status: "REFUSED", cut: { head, incarnation: id } } satisfies Admission;
            }
            commits = stored.status === "SAME" ? [stored.t] : [];
          } else commits = yield* attemptAt(entry.id, head);
          if ((yield* guardedIncarnation) !== id) return { status: "UNKNOWN" } satisfies Admission;
          const commit = commits[0];
          // Only this request's own commit admits it, which lies past the basis: an entry with
          // the id at or before the basis, or at a commit other than the answered one,
          // refused this insert.
          const own = commit !== undefined && commit > basis.head && (!answered || commit === head);
          if (commits.length === 1 && commit !== undefined && own) {
            return {
              status: "ADMITTED",
              cut: { head: commit, incarnation: id },
            } satisfies Admission;
          }
          if (answered || (commit !== undefined && commit <= basis.head)) {
            return { status: "REFUSED", cut: { head, incarnation: id } } satisfies Admission;
          }
          return { status: "UNKNOWN" } satisfies Admission;
        })
      ).pipe(Effect.catch(() => Effect.succeed({ status: "UNKNOWN" } satisfies Admission)));
    }).pipe(Effect.withSpan("Ledger.admit"));

  return {
    ...receipts,
    ...makeDispatch(source, dispatchConditions),
    append,
    appendGuarded,
    admit: (entry, basis, mode) => admitEntry(entry, basis, mode),
  };
};
