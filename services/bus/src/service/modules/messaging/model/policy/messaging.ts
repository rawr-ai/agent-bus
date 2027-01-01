import type { AddressPermits } from "@agent-bus/coordination/contract";
import type { Ledger } from "@agent-bus/store/contract";
import type { Ownership, StandingPolicy } from "../../../../model/policy";
import type { EntryOrigin } from "../../../../model/policy/entry-admission";
import { makeActivity } from "./activity";
import { makePublish } from "./publish";
import { MAX_STORED_ENTRY_BYTES } from "./stored-entry";

export function makeMessaging(
  ownership: Ownership,
  ledger: Ledger["Service"],
  permits: Pick<AddressPermits, "claiming">,
  standing: StandingPolicy,
  originFor: EntryOrigin,
  noteDirect: ((address: string, t: number, installation: string) => void) | undefined,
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
