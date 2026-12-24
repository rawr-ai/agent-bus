import type { WakeScanHandler } from "@agent-bus/store/contract";
import { Effect } from "effect";
import { LedgerError } from "../../../../../../src/domain.ts";
import type { Ledger } from "../../../../../../src/Ledger.ts";
import type { Pin } from "../../../../../../src/Query.ts";
import { scanWake } from "./wake-scan";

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

/** An authenticated peer can ask for routing evidence only. The same commit
 * must still identify the cut after every history window has been read. */
export const bindWakeEvidence =
  (
    ledger: Pick<
      Ledger["Service"],
      "instance" | "sourceCommitAt" | "readAt" | "mailboxCandidatesAt"
    >
  ): WakeScanHandler =>
  (range, commit) =>
    Effect.gen(function* () {
      const { cut, from } = range;
      const refused = new LedgerError({
        message: "The paired mailbox cut could not be confirmed.",
      });
      if (cut.incarnation !== ledger.instance || from < 0 || from >= cut.head)
        return yield* refused;
      if ((yield* ledger.sourceCommitAt(cut)) !== commit) return yield* refused;
      const result = yield* scanWake(ledger, range);
      if ((yield* ledger.sourceCommitAt(cut)) !== commit) return yield* refused;
      return result;
    });
