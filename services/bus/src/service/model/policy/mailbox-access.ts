import type { AddressPermits } from "@agent-bus/coordination/contract";
import { LedgerError, NotJoined } from "@agent-bus/protocol/errors";
import { Effect } from "effect";
import type { Ledger } from "../../../../../../src/Ledger.ts";
import {
  encodeMailboxFact,
  type MailboxState,
  mailboxInstallationRef,
  mailboxPresenceRef,
  mailboxRunRef,
} from "../../../../../../src/mailbox-model.ts";
import type { Pin } from "../../../../../../src/Query.ts";
import {
  hintBasis,
  incompleteMailbox,
  type MailboxAccess,
  type MailboxBasis,
  readMailboxSlice,
} from "./mailbox-read.ts";
import type { Ownership } from "./ownership";
import { runOf, type Subscriber } from "./subscriptions";

/** One writer shares empty scans between owner reads and delivery. Only the owner can acknowledge. */
export function makeMailboxAccess(
  {
    installation,
    local,
    unresolvedMailbox,
    ownedIn,
    noSession,
    touch,
    changeWaits,
  }: Pick<
    Ownership,
    | "installation"
    | "local"
    | "unresolvedMailbox"
    | "ownedIn"
    | "noSession"
    | "touch"
    | "changeWaits"
  >,
  ledger: MailboxAccess["ledger"] & Pick<Ledger["Service"], "mailboxRouteSubjectsAt">,
  permits: Pick<AddressPermits, "exclusive">
) {
  const unprovedSource = () =>
    new LedgerError({
      message:
        "The original mailbox import does not establish this holding's read source. Nothing was served or changed. Ask the operator to reconcile the retained evidence; do not rejoin or replay.",
    });

  /** Only an intact initial import can identify the source, including a confirmed nonlocal one. */
  const legacyReadOnSource = (
    subscriber: Subscriber,
    cut: Pin,
    state: Extract<MailboxState, { status: "FOUND" }>
  ) =>
    Effect.gen(function* () {
      if (subscriber.presence.installation !== undefined || subscriber.presence.status !== "joined")
        return false;
      let first = state.current;
      if (first.t !== state.initialT) {
        const original = yield* ledger.mailboxAt(subscriber.address, {
          ...cut,
          head: state.initialT,
        });
        if (original.status !== "FOUND" || original.current.t !== state.initialT)
          return yield* unprovedSource();
        const intact = yield* ledger.mailboxReceiptAt(
          subscriber.address,
          original.current.record.operation,
          cut
        );
        if (intact.status === "UNAVAILABLE")
          return yield* new LedgerError({
            message:
              "The original mailbox import receipt could not be read. This call served and changed nothing. Retry the same call once when the store is available, keeping the same readId or acknowledgement receipt. Do not rejoin.",
          });
        if (
          intact.status !== "FOUND" ||
          intact.t !== state.initialT ||
          encodeMailboxFact(intact.record) !== encodeMailboxFact(original.current.record)
        )
          return yield* unprovedSource();
        first = intact;
      }
      const { record } = first;
      // An ordinary start is not a missing import; it never carried a manual-read grant.
      if (record.kind === "start" && record.origin !== "import") return false;
      if (
        record.kind !== "start" ||
        record.previous !== null ||
        record.legacySource?.cut.incarnation !== cut.incarnation ||
        record.legacySource.presenceRef !== mailboxPresenceRef(subscriber.joinId) ||
        record.runRef !== mailboxRunRef(runOf(subscriber)) ||
        (state.current.t !== state.initialT &&
          (state.current.record.kind !== "ack" ||
            state.current.record.runRef !== record.runRef ||
            state.current.record.subscription.presenceRef !== record.legacySource.presenceRef))
      )
        return yield* unprovedSource();
      return record.legacySource.installationRef === mailboxInstallationRef(installation);
    });

  const basisFor = (subscriber: Subscriber, cut: Pin, purpose: "owner" | "delivery") =>
    Effect.gen(function* () {
      const address = subscriber.address;
      const notLocal = () =>
        new NotJoined({
          address,
          message: "This holding did not join from this installation; nothing was changed.",
        });
      if (
        !local(subscriber) &&
        (purpose === "delivery" || subscriber.presence.installation !== undefined)
      )
        return yield* notLocal();
      const state = yield* ledger.mailboxAt(address, cut);
      if (state.status === "UNRESOLVED") return yield* unresolvedMailbox(state.reason);
      if (state.status !== "FOUND") {
        if (!local(subscriber)) return yield* unprovedSource();
        return yield* new NotJoined({
          address,
          message: "This holding has no ledger position; nothing was changed.",
        });
      }
      if (!local(subscriber) && !(yield* legacyReadOnSource(subscriber, cut, state)))
        return yield* notLocal();
      return {
        subscriber,
        cut,
        position: state.position,
        positionOperation: state.current.record.operation,
      } satisfies MailboxBasis;
    });

  const hints = new Map<
    string,
    {
      readonly basis: string;
      readonly through: number;
      readonly nativeCommit: string | undefined;
    }
  >();
  const nativeCommitMatches = (cut: Pin, expected: string) =>
    ledger.sourceCommitAt(cut).pipe(
      Effect.map((found) => found === expected),
      Effect.orElseSucceed(() => false)
    );

  const pendingStart = (basis: MailboxBasis) =>
    Effect.gen(function* () {
      const { subscriber, cut, position } = basis;
      const hint = hints.get(subscriber.address);
      if (hint === undefined) return position;
      // An empty hint has no proof about edits to older candidates. The guarded
      // provider can use it for ordinary reads only at its original native cut.
      if (ledger.mailboxRouteSubjectsAt !== undefined && hint.through !== cut.head) return position;
      if (hint.basis === hintBasis(basis) && hint.through >= position && hint.through <= cut.head) {
        const nativeCommit = ledger.nativeCommitFor?.(cut);
        if (nativeCommit === undefined) {
          if (ledger.nativeCommitFor === undefined) return hint.through;
        } else if (hint.nativeCommit !== undefined) {
          const same =
            hint.through === cut.head
              ? hint.nativeCommit === nativeCommit
              : yield* nativeCommitMatches(
                  { head: hint.through, incarnation: cut.incarnation },
                  hint.nativeCommit
                );
          if (same) return hint.through;
        }
      }
      hints.delete(subscriber.address);
      return position;
    });

  const confirmNativeCut = (cut: Pin) =>
    Effect.gen(function* () {
      const native = ledger.nativeCommitFor?.(cut);
      if (native !== undefined && !(yield* nativeCommitMatches(cut, native))) {
        return yield* new LedgerError({
          message: "The native commit changed or could not be confirmed. Nothing was delivered.",
        });
      }
    });

  /** Shared pinned proof; only a successful empty pass may choose to retain its progress. */
  const pending = (basis: MailboxBasis, start?: number) =>
    Effect.gen(function* () {
      const { subscriber, cut } = basis;
      const from = start ?? (yield* pendingStart(basis));
      const result = yield* readMailboxSlice(ledger, from, cut, subscriber);
      if (from > basis.position) yield* confirmNativeCut(cut);
      return result;
    }).pipe(Effect.withSpan("Bus.pending"));

  const rememberEmpty = (basis: MailboxBasis) =>
    Effect.gen(function* () {
      const {
        cut,
        position,
        subscriber: { address },
      } = basis;
      if (cut.head <= position) return;
      const nativeCommit = ledger.nativeCommitFor?.(cut);
      if (ledger.nativeCommitFor !== undefined && nativeCommit === undefined) return;
      const identity = hintBasis(basis);
      const previous = hints.get(address);
      if (
        previous?.basis === identity &&
        previous.through === cut.head &&
        previous.nativeCommit === nativeCommit
      )
        return;
      if (nativeCommit !== undefined && !(yield* nativeCommitMatches(cut, nativeCommit))) return;
      hints.set(address, { basis: identity, through: cut.head, nativeCommit });
    });

  const wholeRead = (basis: MailboxBasis, start?: number) =>
    pending(basis, start).pipe(
      Effect.flatMap(({ entries, damage }) =>
        damage === undefined ? Effect.succeed(entries) : Effect.fail(incompleteMailbox(damage))
      )
    );

  const mailbox: MailboxAccess = {
    ledger,
    permits,
    ownedIn,
    local,
    noSession,
    touch,
    changeWaits,
    mailboxBasis: (subscriber, cut) => basisFor(subscriber, cut, "owner"),
    pending,
    rememberEmpty,
    forgetHint: (address) => {
      hints.delete(address);
    },
  };

  // A witnessed import authorizes an owner read on its source. It never installs a wake route.
  const delivery = {
    mailboxBasis: (subscriber: Subscriber, cut: Pin) => basisFor(subscriber, cut, "delivery"),
    pendingStart,
    wholeRead,
    rememberEmpty,
    nativeCommitMatches,
    confirmNativeCut,
  };
  return { mailbox, delivery };
}
