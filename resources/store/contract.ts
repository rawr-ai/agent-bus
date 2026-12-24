import type { AddressCommand } from "@agent-bus/protocol/activity";
import type { LedgerError } from "@agent-bus/protocol/errors";
import type { Message } from "@agent-bus/protocol/messages";
import { Context, type Duration, type Effect, type Layer, type Option, type Scope } from "effect";
import type { HttpClient } from "effect/http";
import type { Ledger } from "../../src/Ledger.ts";

export const HISTORY_DEADLINE = "10 seconds";

/**
 * The most bytes the ledger's point read of one entry reads (Fluree's whole-entry JSON-LD
 * bound). A retried send is settled by that read, so an entry it can't read back can't be
 * retried: every new send is sized against it before its write.
 */
export const ENTRY_READ_BYTES = 32 * 1024 * 1024;

type StoreIO<A> = Effect.Effect<A, LedgerError>;

/** The ledger's identity at one moment: its head commit and the incarnation it belongs to. */
export interface Pin {
  /** The latest commit `t`. */
  readonly head: number;
  /** The first commit's ID. Two diverging histories can share this ancestor. */
  readonly incarnation: string;
}

/** The selected position and its full digest, resolved from the provider. */
export interface Snapshot {
  readonly cut: Pin;
  readonly commit: string;
}

/** A replacement is conclusive at genesis. An out-of-range t has a head but no snapshot. */
export type Observation =
  | { readonly replaced: true }
  | { readonly pin: Pin; readonly snapshot?: Snapshot };

/** Agent JSON's result for a single-ledger SELECT. */
export interface SparqlResult {
  /** Each variable's datatype, or its datatypes when they vary. */
  readonly columns: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** The commit Fluree reports it read. */
  readonly t: number;
  /** Fluree cut rows to its byte budget: formatter metadata, not the end of the relation. */
  readonly truncated: boolean;
}

/**
 * Read-only access to the ledger. Saved pages also name the full native
 * commit at their selected transaction, including on a continuation.
 */
export class QueryGateway extends Context.Service<
  QueryGateway,
  {
    readonly pin: Effect.Effect<Pin, LedgerError>;
    /** Observe the live head and resolve a saved view, including on a continuation. */
    readonly inspect: (
      t?: number,
      expectedLedger?: string
    ) => Effect.Effect<Observation, LedgerError>;

    /** A JSON-LD query at commit `t`. Only a response over the byte limit fails with the supplied marker. */
    readonly jsonld: (
      t: number,
      body: Record<string, unknown>,
      overflow?: LedgerError,
      commit?: string
    ) => Effect.Effect<unknown, LedgerError>;
    /** An already validated SPARQL SELECT at commit `t`, as budgeted Agent JSON. */
    readonly sparql: (t: number, text: string) => Effect.Effect<SparqlResult, LedgerError>;
  }
>()("agent-bus/QueryGateway") {}

export interface FlureeConfig {
  /** Transaction server origin, e.g. http://127.0.0.1:8095 */
  readonly url: string;
  /** Ledger id, e.g. agent-bus:main */
  readonly ledger: string;
  /** Bearer token for a server that requires authentication. Never logged. */
  readonly token?: string | undefined;
}

export type FlureeCreation =
  | { readonly status: "CREATED"; readonly cut: Pin }
  | { readonly status: "CONFLICT" | "UNKNOWN" };

/** Installation may probe, spend a first-use grant on one create, or open an
 * existing ledger. The existing-only path cannot initialize missing data. */
export interface InstallationStore {
  readonly exists: (
    config: FlureeConfig
  ) => Effect.Effect<boolean, LedgerError, HttpClient.HttpClient>;
  readonly createOnce: (
    config: FlureeConfig
  ) => Effect.Effect<FlureeCreation, never, HttpClient.HttpClient>;
  readonly openExisting: (
    config: FlureeConfig
  ) => Layer.Layer<Ledger | QueryGateway, LedgerError, HttpClient.HttpClient>;
}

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
}

export type MailboxHistoryMethods = Pick<
  Ledger["Service"],
  "read" | "readAt" | "recentRecipients" | "mailboxCandidatesAt" | "mailboxRouteSubjectsAt"
>;

type ProjectionBody = Readonly<Record<string, unknown>>;
/** One admitted ledger. Physical limits and request lifetimes stay with the provider.
 * The store chooses when to read evidence and when to dispatch a single write. */
export interface GuardedSource {
  readonly instance: string;
  readonly timeout: Duration.Input;
  readonly head: StoreIO<number>;
  readonly incarnation: StoreIO<string>;
  readonly bounded: <A>(effect: StoreIO<A>) => StoreIO<A>;
  readonly checkEntryCut: (from: number, cut: Pin) => StoreIO<number>;
  readonly at: (head: number, body: ProjectionBody) => StoreIO<unknown>;
  readonly entryQuery: (head: number, body: ProjectionBody) => StoreIO<unknown>;
  readonly writeCommand: (body: ProjectionBody) => StoreIO<void>;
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

export type AdmissionMethods = Pick<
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

type NativeCommit = { readonly id: string; readonly raw: unknown };
/** A presence entry or a command node at its commit. */
export type Logged =
  | { readonly kind: "presence"; readonly t: number; readonly message: Message }
  | {
      readonly kind: "command";
      readonly t: number;
      readonly operation: string;
      readonly command: AddressCommand;
    };

/**
 * The direct candidates committed after an anchor: the first qualifying message, and whether
 * any candidate could not be decoded or the scan stopped short of the cut.
 */
export interface DirectScan {
  readonly found?: { readonly ts: string; readonly t: number } | undefined;
  readonly damaged: boolean;
  readonly complete: boolean;
}

export interface ActivitySource {
  readonly retainedBytes: number;
  readonly reuseUnchanged: boolean;
  readonly bounded: <A>(effect: StoreIO<A>) => StoreIO<A>;
  readonly tip: StoreIO<{ head: number; nativeCommit: string | undefined }>;
  readonly showCommit: (head: number) => StoreIO<NativeCommit>;
  readonly checkedCommitAt: (cut: Pin) => StoreIO<NativeCommit>;
  readonly decodeJsonBody: (bytes: ArrayBuffer | Uint8Array) => StoreIO<unknown>;
  readonly presence: (
    kind: "presence" | "presence_witness",
    head: number,
    body: ProjectionBody
  ) => StoreIO<unknown>;
  readonly nativePresence: (
    commit: string,
    head: number,
    body: ProjectionBody
  ) => StoreIO<Option.Option<{ response: unknown; bytes: ArrayBuffer }>>;
  readonly nativeCommands: (
    commit: string,
    head: number,
    body: ProjectionBody,
    observe: (bytes: Uint8Array) => void
  ) => StoreIO<unknown>;
  readonly log: QueryGateway["Service"]["jsonld"];
  readonly direct: QueryGateway["Service"]["jsonld"];
}

export interface MailboxStores {
  readonly ownershipEra: ProjectionBody;
  readonly context: Readonly<Record<string, string>>;
  readonly fullText: { readonly language: string; readonly properties: readonly string[] };
  readonly open: (sources: {
    history: MailboxHistorySource;
    guarded: GuardedSource;
    activity: ActivitySource;
  }) => AdmissionMethods &
    MailboxHistoryMethods &
    Pick<
      Ledger["Service"],
      | "guardedPoint"
      | "readCommand"
      | "appendCommand"
      | "readEntry"
      | "presenceAt"
      | "log"
      | "direct"
      | "nativeCommitFor"
    >;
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
