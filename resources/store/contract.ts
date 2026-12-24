import type { Effect, Scope } from "effect";
import type { LocatedPresence } from "../../src/activity-read.ts";
import type { LedgerError, Message } from "../../src/domain.ts";
import type { Ledger } from "../../src/Ledger.ts";
import type { Pin, QueryGateway } from "../../src/Query.ts";

export const HISTORY_DEADLINE = "10 seconds";

type HistoryRead<A> = Effect.Effect<A, LedgerError>;
type Projection =
  | "carriers"
  | "candidate_types"
  | "candidate_events"
  | "candidate_routes"
  | "targeted_routes"
  | "route_changes"
  | "recent_recipients"
  | "message_history";

/** Only the history store receives this admitted source. A projection cannot
 * choose the ledger, visibility, deadline or response budget. */
export interface MailboxHistorySource {
  readonly name: string;
  readonly end: HistoryRead<number>;
  readonly guardedHead: HistoryRead<number>;
  readonly unfiltered: boolean;
  readonly carrierOverflow: LedgerError;
  readonly routeOverflow: LedgerError;
  readonly bounded: <A>(
    effect: HistoryRead<A>,
    stage: "carriers" | "candidates" | "guard"
  ) => HistoryRead<A>;
  readonly checkEntryCut: (from: number, cut: Pin) => HistoryRead<number>;
  readonly history: (
    kind: Projection,
    start: number,
    stop: number,
    body: Record<string, unknown>
  ) => HistoryRead<unknown>;
  readonly witnessesAt: (
    cut: Pin,
    subjects: readonly string[]
  ) => HistoryRead<readonly LocatedPresence[]>;
}

export type MailboxHistoryFactory = (
  source: MailboxHistorySource
) => Pick<
  Ledger["Service"],
  "read" | "readAt" | "recentRecipients" | "mailboxCandidatesAt" | "mailboxRouteSubjectsAt"
>;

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

export type WakeScanHandler = (
  range: WakeScanInput,
  commit: string
) => Effect.Effect<WakeScanResult, LedgerError>;

/** The writer's dependencies all come from one admitted history. Only the
 * serving installation has a listener, scoped to its mounted local host. */
export interface Store {
  readonly installation: string;
  readonly ledger: Ledger["Service"];
  readonly gateway: QueryGateway["Service"];
  readonly listen?: (scan: WakeScanHandler) => Effect.Effect<void, LedgerError, Scope.Scope>;
}
