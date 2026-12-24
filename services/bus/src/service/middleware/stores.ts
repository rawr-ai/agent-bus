import type { Ledger } from "../../../../../src/Ledger.ts";
import type { QueryGateway } from "../../../../../src/Query.ts";
import { base } from "../base";
import { makeOrientationStore, records } from "../db/stores/orientation";

export { makeAdmission } from "../db/stores/admission";
export { makeMailboxHistory } from "../db/stores/mailbox-history";
export { ownershipEra } from "../db/stores/ownership";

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
