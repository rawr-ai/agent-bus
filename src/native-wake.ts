import { Effect } from "effect";
import { LedgerError, type Message, Presence } from "./domain.ts";
import { MAILBOX_WINDOW } from "./history-windows.ts";
import { messageIri, validEntryId } from "./Ledger.ts";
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
export const canonicalSubject = (subject: string) => {
  const id = subject.slice(messageIri("").length);
  return validEntryId(id) && subject === messageIri(id);
};
export const closedThrough = (position: number, head: number) =>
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
    if (!canonicalSubject(subject)) return { routes };
    if (end <= closed && subject > upper) upper = subject;
  }
  return { routes, upper };
});
