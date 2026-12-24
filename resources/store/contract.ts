import type { Duration, Effect, Scope } from "effect";
import type { LocatedPresence } from "../../src/activity-read.ts";
import type { LedgerError, Message } from "../../src/domain.ts";
import type { Ledger } from "../../src/Ledger.ts";
import type { Pin, QueryGateway } from "../../src/Query.ts";

export const HISTORY_DEADLINE = "10 seconds";

type StoreIO<A> = Effect.Effect<A, LedgerError>;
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
  readonly end: StoreIO<number>;
  readonly guardedHead: StoreIO<number>;
  readonly unfiltered: boolean;
  readonly carrierOverflow: LedgerError;
  readonly routeOverflow: LedgerError;
  readonly bounded: <A>(
    effect: StoreIO<A>,
    stage: "carriers" | "candidates" | "guard"
  ) => StoreIO<A>;
  readonly checkEntryCut: (from: number, cut: Pin) => StoreIO<number>;
  readonly history: (
    kind: Projection,
    start: number,
    stop: number,
    body: Record<string, unknown>
  ) => StoreIO<unknown>;
  readonly witnessesAt: (
    cut: Pin,
    subjects: readonly string[]
  ) => StoreIO<readonly LocatedPresence[]>;
}

export type MailboxHistoryFactory = (
  source: MailboxHistorySource
) => Pick<
  Ledger["Service"],
  "read" | "readAt" | "recentRecipients" | "mailboxCandidatesAt" | "mailboxRouteSubjectsAt"
>;

type ProjectionBody = Readonly<Record<string, unknown>>;
export interface Transition {
  readonly id: string;
  readonly previous: string | null;
  readonly t: number;
}

/** One admitted ledger. Physical limits and request lifetimes stay with the provider.
 * The store chooses when to read evidence and when to dispatch a single write. */
export interface GuardedSource {
  readonly instance: string;
  readonly timeout: Duration.Input;
  readonly head: StoreIO<number>;
  readonly incarnation: StoreIO<string>;
  readonly bounded: <A>(effect: StoreIO<A>) => StoreIO<A>;
  readonly checkEntryCut: (from: number, cut: Pin) => StoreIO<number>;
  readonly presenceAt: Ledger["Service"]["presenceAt"];
  readonly transition: (address: string, basis: Pin) => StoreIO<Transition | undefined>;
  readonly at: (head: number, body: ProjectionBody) => StoreIO<unknown>;
  readonly guardedQuery: (head: number, body: ProjectionBody) => StoreIO<unknown>;
  readonly history: (
    from: number,
    through: number,
    body: ProjectionBody,
    kind: "ownership" | "receipt_type" | "message_type"
  ) => StoreIO<unknown>;
  readonly update: (body: ProjectionBody) => StoreIO<number>;
  readonly insert: (node: ProjectionBody) => StoreIO<unknown>;
}

export type AdmissionFactory = (
  source: GuardedSource
) => Pick<
  Ledger["Service"],
  | "append"
  | "appendGuarded"
  | "ownershipEraAt"
  | "admit"
  | "mailboxAt"
  | "mailboxReceiptAt"
  | "admitWithStart"
  | "appendMailboxAck"
>;

export interface MailboxStores {
  readonly ownershipEra: ProjectionBody;
  readonly makeHistory: MailboxHistoryFactory;
  readonly makeAdmission: AdmissionFactory;
}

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
