import type { AddressPermits } from "@agent-bus/coordination/contract";
import type { Effect } from "effect";
import type { Origin } from "../../../../../../../../src/domain.ts";
import type { Ledger } from "../../../../../../../../src/Ledger.ts";
import { MAX_STORED_ENTRY_BYTES } from "../../../../../../../../src/message-carrier.ts";
import type { Ownership, StandingPolicy } from "../../../../model/policy";
import { makeActivity } from "./activity";
import { makePublish } from "./publish";

export function makeMessaging(
  ownership: Ownership,
  ledger: Ledger["Service"],
  permits: Pick<AddressPermits, "claiming">,
  standing: StandingPolicy,
  originFor: (cwd: string | undefined) => Effect.Effect<Origin>,
  storedEntryBytes = MAX_STORED_ENTRY_BYTES
) {
  return {
    publish: makePublish(ownership, ledger, permits, standing, originFor, storedEntryBytes),
    activity: makeActivity(ownership, ledger, permits),
  };
}
