import { Effect } from "effect";
import { LedgerError, type Message, Presence, type Subscriber } from "./domain.ts";
import { HISTORY_DEADLINE, MAILBOX_WINDOW } from "./history-windows.ts";
import { type Ledger, messageIri, validEntryId } from "./Ledger.ts";
import { expired } from "./mailbox-deadline.ts";
import { incompleteMailbox, type MailboxReader, readMailboxEvidence } from "./mailbox-read.ts";
import type { Pin } from "./Query.ts";

export type Route = {
  readonly end: number;
  readonly message: Pick<Message, "id" | "ts" | "to" | "pierce">;
};
export type WakeScanInput = {
  readonly from: number;
  readonly cut: Pin;
  readonly address: string;
  readonly topics: readonly string[];
};
export type WakeScanResult = {
  readonly routes: ReadonlyArray<Route>;
  /** Greatest typed subject in the closed windows, or empty if none. Absent if reuse is unsafe. */
  readonly upper?: string;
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
  /** Greatest typed subject in the complete windows we can skip. */
  readonly upper: string | undefined;
  readonly routes: Uint8Array;
  readonly bytes: number;
};

export const encodeProof = (routing: ReadonlyArray<Route>, budget: number) => {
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

/** Reconcile a pinned history range and project its wake evidence. Only address and topics
 * participate in recipient matching. The caller owns cut confirmation and proof retention. */
export const scanWake = Effect.fn("scanWake")(function* (
  ledger: Pick<MailboxReader, "readAt" | "mailboxCandidatesAt">,
  { from, cut, address, topics }: WakeScanInput
): Effect.fn.Return<WakeScanResult, LedgerError> {
  const subscriber = {
    address,
    presence: new Presence({ status: "joined", runtime: "other", topics }),
    joinId: "",
  };
  const { entries, damage, typed, borrowed } = yield* readMailboxEvidence(
    ledger,
    from,
    cut,
    subscriber
  );
  if (damage !== undefined) return yield* incompleteMailbox(damage);
  const routes = entries.map(({ end, message: { id, ts, to, pierce } }) => ({
    end,
    message: { id, ts, to, ...(pierce === undefined ? {} : { pierce }) },
  }));
  if (borrowed) return { routes };

  // A late ID below an open window's maximum is safe to replay. Once the
  // window closes, include all its typed siblings in the next guard.
  const closed = closedThrough(from, cut.head);
  let upper = "";
  for (const { subject, end } of typed) {
    if (!canonical(subject)) return { routes };
    if (end <= closed && subject > upper) upper = subject;
  }
  return { routes, upper };
});

/** Only the paired unrestricted requester can move a long reconciliation beside Fluree. */
export const pairedScan = (
  ledger: Pick<Ledger["Service"], "remoteWakeScan">,
  cut: Pin,
  from: number,
  commit: string | undefined
) =>
  ledger.remoteWakeScan !== undefined && commit !== undefined && cut.head - from > 4000
    ? { scan: ledger.remoteWakeScan, commit }
    : undefined;

/** One serving process, one explicitly unrestricted provider. The address lock serializes
 * updates for each inbox. Everything retained here is lost on restart. */
export const advancingWakeReader = (
  ledger: Pick<
    MailboxReader,
    "readAt" | "mailboxCandidatesAt" | "nativeCommitFor" | "remoteWakeScan"
  >,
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
  return ({ subscriber, cut, position }: Basis, key: string) =>
    Effect.gen(function* () {
      const { address } = subscriber;
      const commit = ledger.nativeCommitFor?.(cut);
      const basis = JSON.stringify([position, key]);
      const old = proofs.get(address);
      const prior = old?.basis === basis && commit !== undefined ? old : undefined;
      if (prior !== undefined && prior.head === cut.head && prior.commit === commit) {
        proofs.delete(address);
        proofs.set(address, prior);
        return decode(prior);
      }

      // Only complete original windows can be kept. A route before a new type in the
      // open window must still participate, even when it predates the previous head.
      let from = position;
      let prefix: Array<Route> | undefined;
      let prefixUpper = "";
      if (
        prior !== undefined &&
        prior.upper !== undefined &&
        prior.head - position >= MAILBOX_WINDOW &&
        cut.head > prior.head &&
        cut.head - prior.head <= MAILBOX_WINDOW &&
        (yield* matches({ incarnation: cut.incarnation, head: prior.head }, prior.commit))
      ) {
        // The ordinary scanner may issue no route query at all for an untyped edit.
        // Check every assertion and retraction, including those on another recipient's
        // subject. Any intersection with the old types rules out using this prefix.
        const subjects = yield* changes(prior.head, cut);
        const high = prior.upper;
        if (subjects !== undefined && subjects.every((s) => canonical(s) && s > high)) {
          from = closedThrough(position, prior.head);
          prefix = decode(prior).filter((entry) => entry.end <= from);
          prefixUpper = high;
        }
      }
      const input: WakeScanInput = { from, cut, address, topics: subscriber.presence.topics };
      const remote = pairedScan(ledger, cut, from, commit);
      const scanned = yield* remote !== undefined
        ? remote.scan(input, remote.commit, basis)
        : scanWake(ledger, input);
      const routing = prefix === undefined ? scanned.routes : prefix.concat(scanned.routes);
      const upper =
        scanned.upper !== undefined && prefixUpper > scanned.upper ? prefixUpper : scanned.upper;
      if (commit !== undefined) {
        const overhead = Buffer.byteLength(
          JSON.stringify([address, basis, cut.head, commit, upper])
        );
        const routes = encodeProof(routing, budget - overhead);
        if (!(yield* matches(cut, commit))) {
          return yield* new LedgerError({
            message: "The native commit changed or could not be confirmed. Nothing was delivered.",
          });
        }
        // No yield between accounting and replacement, including concurrent inboxes.
        forget(address);
        if (routes !== undefined && routes.byteLength + overhead <= budget) {
          const bytes = routes.byteLength + overhead;
          while (retained + bytes > budget) {
            const oldest = proofs.keys().next();
            if (oldest.done) break;
            forget(oldest.value);
          }
          proofs.set(address, { basis, head: cut.head, commit, upper, routes, bytes });
          retained += bytes;
        }
      } else {
        forget(address);
      }
      return routing;
    }).pipe(
      Effect.timeoutOrElse({
        duration: HISTORY_DEADLINE,
        orElse: () => expired("wake"),
      })
    );
};
