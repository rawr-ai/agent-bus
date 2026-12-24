import type { Ledger } from "../../../../../../src/Ledger.ts";
import type { Pin } from "../../../../../../src/Query.ts";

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
