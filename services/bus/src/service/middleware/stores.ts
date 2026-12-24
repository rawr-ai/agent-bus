import type { MailboxStores } from "@agent-bus/store/contract";
import type { Ledger } from "../../../../../src/Ledger.ts";
import type { QueryGateway } from "../../../../../src/Query.ts";
import { base } from "../base";
import { makeActivityStore } from "../db/stores/activity";
import { makeAdmission } from "../db/stores/admission";
import { makeEntryStore } from "../db/stores/entry";
import { makeMailboxHistory } from "../db/stores/mailbox-history";
import { entryContext } from "../db/stores/message-entry";
import { makeOrientationStore, records } from "../db/stores/orientation";
import { ownershipEra } from "../db/stores/ownership";

// Both consumers share the evidence from this ledger opening. Neither publishes it to callers.
export const mailboxStores: MailboxStores = {
  ownershipEra,
  context: entryContext,
  fullText: { language: "en", properties: ["bus:body", "bus:subject"] },
  open: ({ history, guarded, activity }) => {
    const { witnessesAt, transition, ...reads } = makeActivityStore(activity, guarded);
    return {
      ...reads,
      ...makeEntryStore(guarded),
      ...makeAdmission({ ...guarded, transition, presenceAt: reads.presenceAt }),
      ...makeMailboxHistory({ ...history, witnessesAt }),
    };
  },
};

export const middleware = base.middleware(({ context, next }) =>
  next({
    context: {
      provided: { ...context.provided, orientation: context.scope.orientation },
    },
  })
);

// The writer constructs these once. Queries receive only the snapshot readers.
export const writerStores = (ledger: Ledger["Service"], gateway: QueryGateway["Service"]) => ({
  orientation: makeOrientationStore(ledger, gateway),
  records,
});
