import type { AddressCommand } from "@agent-bus/protocol/activity";
import type { LedgerError } from "@agent-bus/protocol/errors";
import type { Message } from "@agent-bus/protocol/messages";
import type { Duration, Effect, Layer, Option, Scope } from "effect";
import type { HttpClient } from "effect/http";
import type { Ledger } from "../../src/Ledger.ts";
import type { Pin, QueryGateway } from "../../src/Query.ts";

export const HISTORY_DEADLINE = "10 seconds";

/**
 * The most bytes the ledger's point read of one entry reads (Fluree's whole-entry JSON-LD
 * bound). A retried send is settled by that read, so an entry it can't read back can't be
 * retried: every new send is sized against it before its write.
 */
export const ENTRY_READ_BYTES = 32 * 1024 * 1024;

type StoreIO<A> = Effect.Effect<A, LedgerError>;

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
