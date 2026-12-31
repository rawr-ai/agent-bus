import type { MailboxBootstrapTarget, Refusal } from "@agent-bus/installation-files/contract";
import type { AddressCommand } from "@agent-bus/protocol/activity";
import type { InvalidQuery, LedgerError } from "@agent-bus/protocol/errors";
import type { Message } from "@agent-bus/protocol/messages";
import type { WakeScanResult as Evidence, WakeRange } from "@agent-bus/protocol/paired";
import type { DispatchKey } from "@agent-bus/protocol/wake";
import {
  Context,
  Duration,
  type Effect,
  type Layer,
  type Option,
  type Scope,
  type Stream,
} from "effect";
import type { HttpClient } from "effect/http";
import type { MailboxAck, MailboxFact, MailboxStart, MailboxState } from "./mailbox.ts";

/** Change stream heartbeat, also the minimum spacing between recipient samples. */
export const POLL_INTERVAL = Duration.seconds(15);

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

/** The guard is evidence for exclusion and retirement. Reading it never grants a write. */
export type DispatchState =
  | { readonly status: "CLOSED"; readonly revision: string | null }
  | { readonly status: "OPEN"; readonly key: DispatchKey };

/** The selected position and its full digest, resolved from the provider. */
export interface Snapshot {
  readonly cut: Pin;
  readonly commit: string;
}

/** A replacement is conclusive at genesis. An out-of-range t has a head but no snapshot. */
export type Observation =
  { readonly replaced: true } | { readonly pin: Pin; readonly snapshot?: Snapshot };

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

/** One operation's command node, read at one cut. */
export type CommandRead =
  | { readonly status: "FOUND"; readonly json: string; readonly t: number; readonly cut: Pin }
  | { readonly status: "ABSENT"; readonly cut: Pin }
  | { readonly status: "MALFORMED"; readonly cut: Pin }
  | { readonly status: "UNAVAILABLE" };

/** A store's companion facts for one guarded message. The provider adds the
 * message itself, its vacancy check and the sender's ownership fence. */
export interface GuardedAppend {
  readonly where: ReadonlyArray<unknown>;
  readonly delete?: { readonly "@id": string; readonly [key: string]: string };
  readonly insert: ReadonlyArray<{ readonly "@id": string; readonly [key: string]: unknown }>;
}

/** Read one subject and its required links. Partial subjects retain an unbound row. */
export type PointQuery = (
  subject: string,
  select: ReadonlyArray<string>,
  fields: Record<string, unknown>,
  ...links: Record<string, unknown>[]
) => Effect.Effect<ReadonlyArray<unknown>, LedgerError>;

/**
 * One entry, read by its id at one cut: the immutable attempted entry a retried send compares
 * against. A node with facts but no single decodable entry of that id is MALFORMED, never ABSENT;
 * any failure to read it is UNAVAILABLE.
 */
export type EntryRead =
  | { readonly status: "FOUND"; readonly message: Message; readonly t: number; readonly cut: Pin }
  | { readonly status: "ABSENT"; readonly cut: Pin }
  | { readonly status: "MALFORMED"; readonly cut: Pin }
  | { readonly status: "UNAVAILABLE" };

/** A decoded entry and the cursor just past it. */
export interface Entry {
  readonly message: Message;
  readonly end: number;
}

/** Every presence entry at one cut, oldest first. */
export interface PresenceRead {
  readonly entries: ReadonlyArray<Message>;
  readonly cut: Pin;
}

/**
 * A guarded entry write, confirmed by reading the attempted entry at its commit.
 * REFUSED wrote nothing. UNKNOWN may have committed.
 */
export type Admission =
  | { readonly status: "ADMITTED"; readonly cut: Pin }
  | { readonly status: "REFUSED"; readonly cut: Pin }
  | { readonly status: "UNKNOWN" };

/** A raw operation witness at the caller's pinned cut; address mismatch never returns its payload. */
export type MailboxReceiptRead =
  | {
      readonly status: "FOUND";
      readonly record: MailboxFact;
      readonly t: number;
      readonly cut: Pin;
    }
  | { readonly status: "ABSENT"; readonly cut: Pin }
  | { readonly status: "ADDRESS_MISMATCH"; readonly cut: Pin }
  | { readonly status: "MALFORMED"; readonly cut: Pin }
  | { readonly status: "UNAVAILABLE" };

/** APPLIED proves only the stored record, not that a holding or a served prefix was valid. */
export type MailboxWrite =
  | { readonly status: "APPLIED"; readonly cut: Pin }
  | { readonly status: "CONFLICT"; readonly cut: Pin }
  | { readonly status: "IDENTITY_MISMATCH"; readonly cut: Pin }
  | { readonly status: "UNKNOWN" };

export interface Slice {
  readonly entries: ReadonlyArray<Entry>;
  /** Cursor past every complete, decoded entry read. A failed read returns no slice. */
  readonly next: number;
}

/** The independently enumerated subject of an asserted or retracted message type. */
export interface MailboxCandidate {
  readonly subject: string;
  readonly end: number;
  /** Absent when the type was retracted or its routing projection cannot be established. */
  readonly routing?: {
    readonly id: string;
    readonly from: string;
    readonly to: ReadonlyArray<string>;
  };
}

export interface LocatedSlice extends Slice {
  readonly entries: ReadonlyArray<Entry & { readonly subject: string }>;
  /** The proof used presence state at this cut. A different cut needs a fresh read. */
  readonly borrowedPresence?: true;
}

export interface MailboxEvidence {
  readonly raw: LocatedSlice;
  readonly typed: ReadonlyArray<MailboxCandidate>;
}

/** A rejected prefix requires the original receipt. An accepted prefix can come
 * with its entire suffix, or the caller must still read that range. */
export type MailboxAdvance =
  { readonly _tag: "Rebuild" } | { readonly _tag: "Reuse"; readonly evidence?: MailboxEvidence };

/**
 * Append-only message storage. Cursors are opaque positions owned by the
 * implementation: commit `t` for the Fluree ledger, byte offsets for the
 * tests' JSONL ledger.
 * `changes` is only a wake-up signal, shared by every reader in the process;
 * reading from a cursor is the authority. Queries over the store go through
 * the separate, read-only `QueryGateway`.
 */
export class Ledger extends Context.Service<
  Ledger,
  {
    /**
     * Identifies this ledger's history. Cursors are kept per instance, so a
     * replaced ledger starts subscribers over instead of skipping messages.
     */
    readonly instance: string;
    /**
     * Unconditional append for fixture entries; address operations use guarded writes.
     * Fluree refuses over-limit indexed text before dispatch in append, admit and appendGuarded.
     */
    readonly append: (message: Message) => Effect.Effect<void, LedgerError | InvalidQuery>;
    /** Run point reads at one transaction (latest if undefined), checking incarnation before and after. */
    readonly guardedPoint: <A>(
      at: number | undefined,
      read: (cut: Pin, query: PointQuery) => Effect.Effect<A, LedgerError>
    ) => Effect.Effect<A, LedgerError>;
    /**
     * Fence the publisher at its authorized basis and attempt the update once. Returns the
     * acknowledged transaction or undefined if uncertain. Neither outcome proves application.
     */
    readonly appendGuarded: (
      entry: Message,
      basis: Pin,
      change: GuardedAppend
    ) => Effect.Effect<number | undefined, LedgerError | InvalidQuery>;
    readonly read: (from: number) => Effect.Effect<Slice, LedgerError>;
    /**
     * Encoded entry assertions in (from, cut.head], at one incarnation and commit. This does not
     * discover a damaged entry with no encoding, or prove audience and served-prefix completeness.
     */
    readonly readAt: (from: number, cut: Pin) => Effect.Effect<LocatedSlice, LedgerError>;
    /** Both independent witnesses for (from, cut.head]. Missing carriers must not
     * hide typed subjects, nor missing types hide asserted carriers. */
    readonly mailboxEvidenceAt: (
      from: number,
      cut: Pin
    ) => Effect.Effect<MailboxEvidence, LedgerError>;
    /** Only for unrestricted history. Check both signs of every message type, id, sender,
     * recipient or encoding change after priorHead, including untyped subjects.
     * If supplied, the evidence covers (from, cut.head], including the old open window. */
    readonly mailboxAdvanceAt?: (
      from: number,
      priorHead: number,
      cut: Pin,
      accepts: (subjects: ReadonlyArray<string>) => boolean
    ) => Effect.Effect<MailboxAdvance, LedgerError>;
    /** Optional provider-local wake evidence at the requested native commit on unrestricted history. */
    readonly remoteWakeScan?: (
      input: WakeScanInput,
      commit: string,
      basis: string
    ) => Effect.Effect<WakeScanResult, LedgerError>;
    /** Lossy address hints for scheduling a slow native sweep. Never a delivery or read proof. */
    readonly recentRecipients?: Effect.Effect<ReadonlyArray<string>, LedgerError>;
    readonly end: Effect.Effect<number, LedgerError>;
    readonly changes: Stream.Stream<void>;
    /**
     * Every presence entry at commit `at` (the head when omitted), oldest first; the latest
     * per address is that peer's state. Damage fails the read.
     */
    readonly presenceAt: (at?: number) => Effect.Effect<PresenceRead, LedgerError>;
    /** Original commit of the still-active ownership era at this exact pin. Never initializes it. */
    readonly ownershipEraAt: (cut: Pin) => Effect.Effect<number, LedgerError>;
    /** Native CID of this exact pinned commit, for comparison with the independent serving anchor. */
    readonly sourceCommitAt: (source: Pin) => Effect.Effect<string, LedgerError>;
    /** The native identity observed with this exact current presence cut, when available. */
    readonly nativeCommitFor?: (source: Pin) => string | undefined;
    /**
     * Appends an entry only if no presence for its sender was written after `basis`, the cut
     * its ownership decision read. One attempt with a fresh id, never resent: a resent id
     * is never stored twice, but its status may report the original admission.
     */
    readonly admit: (
      entry: Message,
      basis: Pin
    ) => Effect.Effect<Admission, LedgerError | InvalidQuery>;
    /**
     * The address's current receipt at one cut. The marker, sole pointer and named receipt are
     * checked together; prior history and unlinked orphan receipts are not audited by this read.
     * Damage, deadline or response-budget exhaustion fails instead of returning an older position.
     */
    readonly mailboxAt: (
      address: string,
      cut: Pin,
      requireClosed?: boolean
    ) => StoreIO<MailboxState>;
    /** Backends without these methods cannot dispatch. A null revision means first absence. */
    readonly dispatchAt?: (address: string, cut: Pin) => StoreIO<DispatchState>;
    /** Only the original live request can use OPENED. A repeated key cannot recover permission. */
    readonly openDispatch?: (
      key: DispatchKey,
      basis: Pin
    ) => StoreIO<"OPENED" | "REFUSED" | "UNKNOWN">;
    /** Requires irreversible retirement. Also fences an open still in flight at key.prior. */
    readonly closeDispatch?: (key: DispatchKey) => StoreIO<"CLOSED" | "REFUSED" | "UNKNOWN">;
    /** A raw immutable receipt at the supplied cut. This is not an authorization check. */
    readonly mailboxReceiptAt: (
      address: string,
      operation: string,
      cut: Pin
    ) => Effect.Effect<MailboxReceiptRead, LedgerError>;
    /**
     * Admit a presence and its initial or replay start in the same transaction, fenced against
     * later presence and position facts. Exact retries may recover an older successful commit;
     * that historical outcome is not a current ownership grant. The caller decides whether the
     * original start was lawful and must authorize any new operation against current state.
     */
    readonly admitWithStart: (
      entry: Message,
      start: MailboxStart,
      basis: Pin
    ) => Effect.Effect<Admission, LedgerError | InvalidQuery>;
    /**
     * Fenced storage only. The caller must prove the holder, run, membership, prefix and carrier
     * at the same basis before writing, and must authorize receipt access separately.
     */
    readonly appendMailboxAck: (
      ack: MailboxAck,
      basis: Pin
    ) => Effect.Effect<MailboxWrite, LedgerError>;
    /**
     * Writes an address command as its own node, `commandIri(operation)`, only if that node
     * holds no command yet. A failure says nothing about whether it committed: read it back.
     */
    readonly appendCommand: (operation: string, json: string) => Effect.Effect<void, LedgerError>;
    /** The operation's command at one pinned cut; any failure to read it is UNAVAILABLE. */
    readonly readCommand: (operation: string) => Effect.Effect<CommandRead>;
    /** Every presence entry and command node committed at or before `t`, oldest first. */
    readonly log: (
      t: number,
      presenceCut?: Pin
    ) => Effect.Effect<ReadonlyArray<Logged>, LedgerError>;
    /**
     * The direct candidates for `address` committed in (after, upTo]: entries whose recipients
     * name it, decoded, until the first that qualifies.
     */
    readonly direct: (
      address: string,
      after: number,
      upTo: number
    ) => Effect.Effect<DirectScan, LedgerError>;
    /** The entry with this id at the current head, decoded; any failure to read it is UNAVAILABLE. */
    readonly readEntry: (id: string) => Effect.Effect<EntryRead>;
  }
>()("agent-bus/Ledger") {}

export interface FlureeConfig {
  /** Transaction server origin, e.g. http://127.0.0.1:8095 */
  readonly url: string;
  /** Ledger id, e.g. agent-bus:main */
  readonly ledger: string;
  /** Bearer token for a server that requires authentication. Never logged. */
  readonly token?: string | undefined;
}

export type FlureeCreation =
  { readonly status: "CREATED"; readonly cut: Pin } | { readonly status: "CONFLICT" | "UNKNOWN" };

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
  ) => Layer.Layer<StoreOpening | QueryGateway, LedgerError, HttpClient.HttpClient>;
}

type Projection =
  | "mailbox_evidence"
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
    stage: "carriers" | "candidates" | "guard" | "evidence"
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
  "read" | "readAt" | "recentRecipients" | "mailboxEvidenceAt" | "mailboxAdvanceAt"
>;

type ProjectionBody = Readonly<Record<string, unknown>>;
/** One admitted ledger. Physical limits and request lifetimes stay with the provider.
 * The store chooses when to read evidence and when to dispatch a single write. */
export interface GuardedSource {
  /** Shared with installation verification. The caller holds the enclosing cut guard. */
  readonly eraAt: (cut: Pin) => StoreIO<number>;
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
  | "admit"
  | "mailboxAt"
  | "mailboxReceiptAt"
  | "dispatchAt"
  | "openDispatch"
  | "closeDispatch"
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

/** Physical access to one history, before Bus constructs any domain stores. */
export class StoreOpening extends Context.Service<
  StoreOpening,
  Pick<
    Ledger["Service"],
    "instance" | "end" | "changes" | "sourceCommitAt" | "ownershipEraAt" | "remoteWakeScan"
  > & {
    readonly history: MailboxHistorySource;
    readonly guarded: GuardedSource;
    readonly activity: ActivitySource;
  }
>()("agent-bus/StoreOpening") {}

export type WakeScanInput = typeof WakeRange.Type;
export type WakeScanResult = typeof Evidence.Type;
export type Route = WakeScanResult["routes"][number];

/** The private Unix listener accepts only an authenticated fixed-path request.
 * Dispatch settles after the service finishes cancellation cleanup. */
export type WakeDispatch = (request: Request) => Promise<Response | undefined>;

/** The writer's dependencies all come from one admitted history. Only the
 * serving installation has a listener, scoped to its mounted local host. */
export interface Store {
  readonly installation: string;
  readonly opening: StoreOpening["Service"];
  readonly gateway: QueryGateway["Service"];
  readonly listen?: (dispatch: WakeDispatch) => Effect.Effect<void, LedgerError, Scope.Scope>;
}

/** Admission can check history without receiving append or general query access. */
export class InstallationReader extends Context.Service<
  InstallationReader,
  Pick<Ledger["Service"], "instance" | "ownershipEraAt" | "sourceCommitAt"> &
    Pick<QueryGateway["Service"], "pin">
>()("agent-bus/InstallationReader") {}

/** Bound to the exact installation and configuration read by the launcher.
 * The bearer stays inside the selected store and its recheck. */
export interface SelectedHistory {
  readonly installation: string;
  readonly target: MailboxBootstrapTarget;
  readonly unchanged: Effect.Effect<void, Refusal>;
  readonly existing: Layer.Layer<InstallationReader, LedgerError>;
}
export interface FirstUseHistory extends SelectedHistory {
  readonly exists: Effect.Effect<boolean, LedgerError>;
  readonly createOnce: Effect.Effect<FlureeCreation>;
}
export interface InstallationHistory {
  readonly selected: Effect.Effect<SelectedHistory, Refusal>;
  readonly firstUse?: FirstUseHistory;
}
