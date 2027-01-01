import type { LedgerError } from "@agent-bus/protocol/errors";
import type { Entry, MailboxEvidence, Pin } from "@agent-bus/store/contract";
import { Effect } from "effect";
import { messageIri, validEntryId } from "./entry-identity.ts";
import {
  closedThrough,
  incompleteMailbox,
  type MailboxReader,
  reconcileMailboxEvidence,
} from "./mailbox-read.ts";
import { matchesRecipient, type Subscriber } from "./subscriptions";

export type WakeRoute = {
  readonly end: number;
  readonly message: Pick<Entry["message"], "id" | "to" | "pierce">;
};

/** Project only after the complete scan has validated and matched the mail.
 * The proof key binds the subscription. Keep every unread ID and its original
 * end, even for muted routes. Standing and mutes are evaluated on each pass. */
export const wakeRoutes = (
  subscriber: Subscriber,
  entries: ReadonlyArray<Entry>
): Array<WakeRoute> =>
  entries.map(({ end, message: { id, to, pierce } }) => ({
    end,
    message: {
      id,
      to: to.filter((recipient) => matchesRecipient(subscriber, recipient)),
      ...(pierce?.includes(subscriber.address) ? { pierce: [subscriber.address] } : {}),
    },
  }));

export const canonicalSubject = (subject: string) => {
  const id = subject.slice(messageIri("").length);
  return validEntryId(id) && subject === messageIri(id);
};

/** Reconcile a pinned history range before retaining its routing evidence.
 * The caller owns cut confirmation and proof retention. */
export const scanWake = Effect.fn("scanWake")(function* (
  ledger: Pick<MailboxReader, "mailboxEvidenceAt">,
  {
    from,
    cut,
    subscriber,
  }: { readonly from: number; readonly cut: Pin; readonly subscriber: Subscriber },
  evidence?: MailboxEvidence
): Effect.fn.Return<{ routes: WakeRoute[]; upper?: string }, LedgerError> {
  const { entries, damage, typed, borrowed } = yield* reconcileMailboxEvidence(
    evidence ?? (yield* ledger.mailboxEvidenceAt(from, cut)),
    from,
    cut,
    subscriber
  );
  if (damage !== undefined) return yield* incompleteMailbox(damage);
  const routes = wakeRoutes(subscriber, entries);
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
