import type { Queued } from "@agent-bus/protocol/home-journal";
import type { Origin } from "@agent-bus/protocol/messages";
import { Context, Duration, Effect, Schema, type Scope } from "effect";

/** Per-attempt revocation, independent of the shared home lifetime. Single-home
 * callers have no second authority. A sent resume must still be handed back. */
export const CodexRouteCurrent = Context.Reference<() => boolean>("agent-bus/CodexRouteCurrent", {
  defaultValue: () => () => true,
});

/** How long the daemon keeps a borrowed thread loaded once it is idle and unsubscribed. */
export const RELEASE_SECONDS = 5;

/** Can Codex resume unattended without changing permissions or waiting for input? */
export type ResumeCompatibility =
  { readonly compatible: true } | { readonly compatible: false; readonly reason: string };

/** The lookup runs with the queue open. Inspect after closing it and releasing the address lock. */
export interface Rollout {
  readonly inspect: Effect.Effect<ResumeCompatibility, CodexError>;
}

export class CodexError extends Schema.TaggedError<CodexError>()("CodexError", {
  method: Schema.String,
  message: Schema.String,
  /** Only a refused admission before starting a direct helper. */
  helperDeferred: Schema.optionalKey(Schema.Literal(true)),
}) {}

export const helperDeferred = new CodexError({
  method: "helper-admission",
  message: "Codex helper admission deferred",
  helperDeferred: true,
});

export const NOT_LISTENING = "no Codex daemon is listening on its control socket";
export const notListening = (error: CodexError) =>
  error.method === "connect" && error.message === NOT_LISTENING;

export const noAnswerWithin = (method: string, timeout: Duration.Duration) =>
  new CodexError({ method, message: `no answer within ${Duration.format(timeout)}` });

export const timeLimit =
  (method: string, timeout: Duration.Duration) =>
  <A, R>(effect: Effect.Effect<A, CodexError, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: timeout,
      orElse: () => Effect.fail(noAnswerWithin(method, timeout)),
    });

/** A deadline passed: the daemon, or whatever it waits on, isn't answering. */
export const timedOut = (error: CodexError) => error.message.startsWith("no answer within");

/**
 * The daemon accepted the resume, reported an active writer or listed the thread.
 * None of these results establishes that a queued item started a turn.
 */
export type Borrowed = "loaded" | "held" | "resident" | "pending" | "full";

/** One ordinary station action. The scope ends on send, spawn or disarm.
 * The synchronous check can be spent once, on this store and thread only. */
export type DaemonIssue = (
  action: "resume" | "start",
  deadlineNanos: bigint,
  store: OrdinaryStore,
  threadId: string
) => Effect.Effect<() => boolean, CodexError, Scope.Scope>;

/** The machine's Codex daemon, asked to load threads so their queued nudges run. */
export interface Daemon {
  readonly borrow: (threadId: string, issue?: DaemonIssue) => Effect.Effect<Borrowed, CodexError>;
  /** A hint only. The borrow itself must still check the reservation. */
  readonly blocked?: (threadId: string) => "pending" | "full" | undefined;
}

export type { Queued } from "@agent-bus/protocol/home-journal";

/** The caller owns the exclusive Bus lifetime through inspection and commit. */
export type FixedInspection = (
  instanceId: string,
  home: string,
  fd: number,
  current: () => boolean
) => Effect.Effect<
  {
    readonly current: () => boolean;
    readonly list: (threadId: string) => Effect.Effect<readonly Queued[], CodexError>;
  },
  CodexError,
  Scope.Scope
>;

/** A managed sender reserves this identity before the first possible queue write. */
export interface ReservedAdd {
  readonly clientUserMessageId: string;
  /** Check the original connection and spend the reservation at the synchronous write boundary. */
  readonly admit: () => boolean;
}

/** Managed callers cannot accidentally use an ordinary, unguarded queue adapter. */
export interface ReservedQueue extends Pick<Queue, "list"> {
  readonly addReserved: (
    threadId: string,
    text: string,
    reservation: ReservedAdd
  ) => Effect.Effect<Queued, CodexError>;
}

/** Keep visible turns even without a user item. The item ID is distinct from a queue receipt. */
export interface CodexTurn {
  readonly turnId: string;
  readonly status: "inProgress" | "completed" | "interrupted" | "failed";
  readonly completedAt: number | null;
  readonly users: ReadonlyArray<{
    readonly itemId: string;
    readonly clientId: string | undefined;
    readonly text: string;
    readonly plainText: boolean;
  }>;
}

/** Bound to an existing native connection. Inspection remains available after local close. */
export interface RetainedCodex {
  readonly ownerId: string;
  readonly admission: HomeAdmission;
  readonly openQueue: Effect.Effect<ReservedQueue, CodexError, Scope.Scope>;
  readonly inspect: (
    threadId: string,
    current: () => boolean
  ) => Effect.Effect<
    { readonly pending: ReadonlyArray<Queued>; readonly turns: ReadonlyArray<CodexTurn> },
    CodexError
  >;
}

/** An exact preimage is required to remove an unspent reservation. */
export type SenderChange = string | { readonly removeIfEqual: string };

/** One exclusive native writer. The wake service owns the meaning of the records. */
export interface SenderJournal {
  readonly owned: () => boolean;
  readonly read: Effect.Effect<ReadonlyArray<{ key: string; value: string }>, CodexError>;
  readonly commit: (
    changes: ReadonlyMap<string, SenderChange>,
    current?: () => boolean
  ) => Effect.Effect<void, CodexError>;
}

export interface SenderStorage {
  readonly provision: (enrollment: string) => Effect.Effect<void, CodexError>;
  readonly claim: (enrollment: string) => Effect.Effect<SenderJournal, CodexError, Scope.Scope>;
}

interface QueueActions {
  readonly add: (
    threadId: string,
    text: string,
    reservation: ReservedAdd,
    deadlineNanos: bigint,
    marks: readonly string[]
  ) => Effect.Effect<Queued, CodexError>;
  readonly remove: (
    threadId: string,
    id: string,
    admit: () => boolean
  ) => Effect.Effect<boolean, CodexError>;
}

/** A thread's queue: whichever app-server has the thread loaded runs its items as turns, in order. */
export interface Queue {
  /** Fixed-account writes keep the original Desktop check and spend one admission at issue. */
  readonly fixed?: QueueActions & {
    readonly boundTo: (store: SwitchStore, instance: string, home: string) => boolean;
  };
  /** Ordinary station mutations still require the configured listener comparison. */
  readonly ordinary?: QueueActions & {
    readonly boundTo: (store: OrdinaryStore) => boolean;
  };
  /** Healthy suppression of mail already reserved under the same exact read position. */
  readonly covered?: (marks: readonly string[]) => boolean;
  /** After a complete listing, an earlier acceptance still needs terminal evidence. */
  readonly awaitingCompletion?: (threadId: string) => boolean;
  /** Fixed Desktop cleanup needs the complete queue but cannot settle a vanished add. */
  readonly list: (
    threadId: string,
    purpose?: "cleanup"
  ) => Effect.Effect<ReadonlyArray<Queued>, CodexError>;
  /** Notify the caller even on interruption when a sent add received no matching answer.
   * Check the enclosing nudge's absolute monotonic deadline before sending. */
  readonly add: (
    threadId: string,
    text: string,
    onUnanswered?: (clientUserMessageId: string, issuedAt?: number) => void,
    deadlineNanos?: bigint,
    marks?: readonly string[]
  ) => Effect.Effect<Queued, CodexError>;
  /**
   * Removes the item with this id, whatever it holds by then; whether one was
   * there. Codex has no delete that checks the content.
   */
  readonly remove: (threadId: string, id: string) => Effect.Effect<boolean, CodexError>;
  /** Where the thread's rollout, its session file, is, from `thread/read`, which loads nothing. */
  readonly rollout: (threadId: string) => Effect.Effect<Rollout, CodexError>;
}

/** Local quiescence only. Counts of unanswered writes are not an inventory of remote work. */
export interface HomeAdmission {
  readonly isClosed: () => boolean;
  readonly isDrained: () => boolean;
  /** A journal observation failed. Local drain no longer proves settlement. */
  readonly lostEvidence: () => boolean;
  readonly close: Effect.Effect<void>;
  readonly drained: Effect.Effect<{
    readonly adds: number;
    readonly removals: number;
    readonly resumes: number;
  }>;
}

export interface CodexConnections {
  /** One read-only helper under the exclusive lifetime descriptor. */
  readonly recoverQueue?: (
    threadId: string,
    fd: number,
    current: () => boolean
  ) => Effect.Effect<readonly Queued[], CodexError>;
  readonly enrolled?: boolean;
  /** Absent for an unavailable home or a stand-in without a lifecycle. */
  readonly admission?: HomeAdmission;
  readonly daemon: Daemon;
  readonly openQueue: Effect.Effect<Queue, CodexError, Scope.Scope>;
}

/** Synchronous with the native boundary. The writer retains the original generation through cleanup. */
export type NativeHazard = "remove" | "resume" | "unsupported" | "conflict";

export interface HomeActivity {
  readonly shared?: () => number;
  readonly verifyHelper?: (codex: string | undefined) => boolean;
  readonly beginCompare?: () => void;
  readonly endCompare?: () => void;
  readonly hazard?: (kind: NativeHazard) => void;
  readonly current: () => boolean;
  readonly enter: () => boolean;
  readonly leave: (unanswered: {
    adds: number;
    removals: number;
    resumes: number;
    helpers: number;
  }) => void;
  readonly reserve: (
    threadId: string,
    clientUserMessageId: string,
    text: string,
    marks?: readonly string[]
  ) => boolean;
  readonly refused: (threadId: string, clientUserMessageId: string) => void;
  readonly accepted: (threadId: string, item: Queued) => void;
  readonly removed: (threadId: string, id: string) => void;
  /** Only this accepted client can supply the missing Desktop turn. */
  readonly missingClient?: (threadId: string) => string | undefined;
  readonly needsHistory?: (threadId: string) => boolean;
  readonly observed?: (threadId: string, turns: readonly CodexTurn[]) => void;
  readonly covered?: (marks: readonly string[]) => boolean;
  readonly listed?: (threadId: string, items: readonly Queued[]) => void;
}

/** Ordinary pickup by an enrolled Desktop. There is no listener to start or borrow. */
export type DesktopQueue = Pick<CodexConnections, "openQueue"> & {
  readonly admission: HomeAdmission;
  readonly enrolled: true;
};

/** Only local installation data supplies homes and assignments. The service
 * matches them to a fresh holding before selecting a queue. */
export interface DesktopWakes {
  /** Only configured CIM homes can prove helper admission through a writer recovery. */
  readonly inspection?: FixedInspection;
  readonly store: SwitchStore;
  readonly routes: unknown;
  readonly current: () => boolean;
  /** The validated default home can have a CIM instance even with no fixed assignments. */
  readonly ordinary: (instanceId: string | undefined) => CodexConnections;
  readonly connect: (instanceId: string, home: string, activity: HomeActivity) => DesktopQueue;
}

export interface Native extends CodexConnections {
  readonly desktops?: DesktopWakes | "disabled";
  /** An opt-in home switch replaces the whole generation. Capture the returned connection per attempt. */
  readonly currentCodex?: () => CodexConnections;
  readonly bindSwitch?: (
    create: (store: SwitchStore) => {
      readonly control: HomeControl;
      readonly handle: SwitchHandler;
    }
  ) => SwitchHandler | undefined;
  readonly originFor: (cwd: string | undefined) => Effect.Effect<Origin>;
}

export interface RexEndpoint {
  readonly socket: string;
  readonly executable: string;
  readonly host: string;
}

export interface RexObserver {
  /** Verify the chosen Unix endpoint and pin the host and installed program. */
  readonly identify: (socket: string) => Effect.Effect<RexEndpoint | undefined>;
  /** Return the instance ID only on exact host, peer, session and view agreement. */
  readonly observe: (endpoint: RexEndpoint, session: string) => Effect.Effect<string | undefined>;
}

export interface RetirementRequest {
  readonly installation: string;
  readonly home: string;
  readonly instanceId: string;
  readonly oldGenerationId: string;
  readonly attemptId: string;
  readonly caseId: string;
  readonly cohortId: string;
  readonly challenge: string;
}

export interface RetirementGuard {
  readonly authorize: Effect.Effect<void, CodexError>;
  readonly current: () => boolean;
  readonly done: Effect.Effect<void>;
}

/** Local action slots share the journal and the helper lifetime witness. */
export interface DispatchStore {
  /** Names with retained dispatch records, independent of current assignments. */
  readonly dispatchAddresses?: () => readonly string[];
  /** Private to a station. The address claim also excludes overlapping recovery on this open journal. */
  readonly dispatch?: (address: string) => Effect.Effect<
    {
      readonly read: () => string | undefined;
      readonly write: (value: string | undefined) => void;
    },
    CodexError,
    Scope.Scope
  >;
  readonly installation: string;
  readonly defaultHome: string;
  readonly current: (home: string) => boolean;
  readonly shared: () => number;
  readonly exclusive: Effect.Effect<number, CodexError, Scope.Scope>;
  readonly verifyHelper: (codex: string | undefined) => boolean;
}

export interface OrdinaryStore extends DispatchStore {
  readonly kind: "ordinary";
  readonly identity: string;
}

/** Local enrollment is separate from the caller's request. Writes are synchronous with dispatch. */
export interface SwitchStore extends DispatchStore {
  readonly enrollment: unknown;
  readonly verified: (instance: string, generation: string) => unknown;
  readonly read: () => readonly { key: string; value: string }[];
  readonly commit: (changes: ReadonlyMap<string, string>, current?: () => boolean) => void;
  readonly retirement: (
    request: RetirementRequest
  ) => Effect.Effect<RetirementGuard, CodexError, Scope.Scope>;
}

export interface HomeControl {
  readonly attach: (connect: (activity: HomeActivity) => CodexConnections) => void;
  readonly current: () => CodexConnections;
}

export type SwitchHandler = (input: unknown) => Effect.Effect<unknown>;

/** Compact verified JSON. Admission also bounds the number of outstanding inputs. */
export const SWITCH_PROOF_BYTES = 1024 * 1024;
