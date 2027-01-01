import { Ledger, type QueryGateway, type StoreOpening } from "@agent-bus/store/contract";
import { base } from "../base";
import { makeActivityStore } from "../db/stores/activity";
import { makeAdmission } from "../db/stores/admission";
import { makeEntryStore } from "../db/stores/entry";
import { makeMailboxHistory } from "../db/stores/mailbox-history";
import { makeOrientationStore, records } from "../db/stores/orientation";
import { makeRecipientHints } from "../model/policy/recipient-hints";

/** Only the writer constructs domain stores. All callers share the proof on
 * the admitted opening, including the first verification before binding. */
export const makeLedger = (
  { history, guarded, activity, ...source }: StoreOpening["Service"],
  recipients = makeRecipientHints()
) => {
  const { witnessesAt, transition, ...reads } = makeActivityStore(activity, guarded);
  const { readEntryIfCurrent, ...entries } = makeEntryStore(guarded);
  return Ledger.of({
    ...source,
    ...reads,
    ...entries,
    ...makeAdmission({ ...guarded, transition, presenceAt: reads.presenceAt, readEntryIfCurrent }),
    ...makeMailboxHistory({ ...history, witnessesAt, recipients }),
  });
};

export const middleware = base.middleware(({ context, next }) =>
  next({
    context: {
      station: context.scope.station(context.invocation.installation),
      // A station's cwd belongs to its own filesystem. Only resident writes may probe this host.
      originFor:
        context.invocation.installation === undefined ? context.deps.native.originFor : undefined,
      provided: { ...context.provided, orientation: context.scope.orientation },
    },
  })
);

// The writer constructs these once. Queries receive only the snapshot readers.
export const writerStores = (ledger: Ledger["Service"], gateway: QueryGateway["Service"]) => ({
  orientation: makeOrientationStore(ledger, gateway),
  records,
});
