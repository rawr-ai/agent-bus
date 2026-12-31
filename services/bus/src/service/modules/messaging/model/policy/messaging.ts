import type { AddressPermits } from "@agent-bus/coordination/contract";
import type { Origin } from "@agent-bus/protocol/messages";
import type { Ledger } from "@agent-bus/store/contract";
import type { Effect } from "effect";
import type { Ownership, StandingPolicy } from "../../../../model/policy";
import { makeActivity } from "./activity";
import { makePublish } from "./publish";
import { MAX_STORED_ENTRY_BYTES } from "./stored-entry";

export function makeMessaging(
  ownership: Ownership,
  ledger: Ledger["Service"],
  permits: Pick<AddressPermits, "claiming">,
  standing: StandingPolicy,
  originFor: (cwd: string | undefined) => Effect.Effect<Origin>,
  noteDirect: ((address: string, t: number) => void) | undefined,
  storedEntryBytes = MAX_STORED_ENTRY_BYTES
) {
  return {
    publish: makePublish(
      ownership,
      ledger,
      permits,
      standing,
      originFor,
      storedEntryBytes,
      noteDirect
    ),
    activity: makeActivity(ownership, ledger, permits),
  };
}
