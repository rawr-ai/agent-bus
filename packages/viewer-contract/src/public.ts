import { canonicalHistoryCriteria, HistoryArgs } from "@agent-bus/history-contract";
import { MessageReferences } from "@agent-bus/history-contract/work";
import { Option, Schema } from "effect";
import {
  INVESTIGATION_PAGE_SIZE,
  MAX_CONTINUATION_LENGTH,
  MAX_HISTORY_LIMIT,
  MAX_ID_LENGTH,
  MAX_PAGES,
  MAX_PARTICIPANT_LENGTH,
  MAX_PEERS,
  MAX_PEERS_PAGE,
  MAX_QUERY_LENGTH,
  MAX_THREAD_MESSAGES,
} from "./limits.ts";
import { canonical, guarded, isRecord, own } from "./validation.ts";

export {
  INVESTIGATION_PAGE_SIZE,
  MAX_CONTINUATION_LENGTH,
  MAX_HISTORY_LIMIT,
  MAX_PAGES,
  MAX_PEERS,
  MAX_PEERS_PAGE,
  MAX_THREAD_MESSAGES,
} from "./limits.ts";

// Wire schemas shared by the browser and observation service.
export const RUNTIMES = ["claude", "codex", "human", "other"] as const;

const OptionalText = Schema.optionalKey(Schema.String);
const Strings = Schema.mutable(Schema.Array(Schema.String));
const Omitted = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
// Exact lengths only: no trimming, normalization or casefolding.
const Query = Schema.String.check(Schema.isMinLength(1)).check(
  Schema.isMaxLength(MAX_QUERY_LENGTH)
);
const Participant = Schema.String.check(Schema.isMinLength(1)).check(
  Schema.isMaxLength(MAX_PARTICIPANT_LENGTH)
);

const OriginSchema = Schema.Struct({
  host: Schema.String,
  cwd: OptionalText,
  repo: OptionalText,
  branch: OptionalText,
});

export const PublicMessageSchema = Schema.Struct({
  ...MessageReferences.fields,
  id: Schema.String,
  ts: Schema.String,
  from: Schema.String,
  to: Strings,
  kind: Schema.Literal("message"),
  body: Schema.String,
  subject: OptionalText,
  replyTo: OptionalText,
  origin: Schema.optionalKey(OriginSchema),
});
export type PublicMessage = typeof PublicMessageSchema.Type;

export const ACTIVITIES = ["active", "inactive", "unknown"] as const;
export const ACTIVITY_REASONS = ["damaged-mail", "incomplete-scan"] as const;

// The serve's mute scopes (@agent-bus/protocol/activity MuteScope); ids are checked for shape only, since the
// serve already checked them.
export const PublicMuteSchema = Schema.Union([
  Schema.Struct({ scope: Schema.Literal("programme") }),
  Schema.Struct({ scope: Schema.Literal("topic"), topic: Schema.String }),
  Schema.Struct({ scope: Schema.Literal("directory"), directory: Schema.String }),
  Schema.Struct({
    scope: Schema.Literal("concern"),
    directory: Schema.String,
    concern: Schema.String,
  }),
]);
export type PublicMute = typeof PublicMuteSchema.Type;

// activity, activeSince, activityReason and mutes are absent from an older serve's rows, and stay
// absent here. A reason accompanies unknown activity only.
export const PublicPeerSchema = Schema.Struct({
  address: Schema.String,
  runtime: Schema.Literals(RUNTIMES),
  topics: Strings,
  host: OptionalText,
  note: OptionalText,
  activity: Schema.optionalKey(Schema.Literals(ACTIVITIES)),
  activeSince: OptionalText,
  activityReason: Schema.optionalKey(Schema.Literals(ACTIVITY_REASONS)),
  mutes: Schema.optionalKey(Schema.mutable(Schema.Array(PublicMuteSchema))),
});
export type PublicPeer = typeof PublicPeerSchema.Type;

export const HistoryInputSchema = Schema.Struct({
  query: Schema.optionalKey(Query),
  participant: Schema.optionalKey(Participant),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_HISTORY_LIMIT })),
});
export type HistoryInput = typeof HistoryInputSchema.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Commit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/**
 * The ledger commit an observation was read at. `ledger` is the incarnation (a ledger
 * replaced under the same name has another); `currentHeadT` is the head when the read
 * finished, present only when it had moved past `t`.
 */
export const SnapshotSchema = Schema.Struct({
  ledger: Schema.String,
  t: Commit,
  currentHeadT: Schema.optionalKey(Commit),
});
export type Snapshot = typeof SnapshotSchema.Type;

/**
 * all: every entry matching the criteria at t, all readable; readable: every matching entry
 * at t was reached, but `damaged` of them could not be read; latest: the newest entries at t,
 * with older ones left out; ranked: best text matches at t, never a complete answer.
 */
export const HISTORY_WINDOWS = ["all", "readable", "latest", "ranked"] as const;
export type HistoryWindow = (typeof HISTORY_WINDOWS)[number];

// Upstream incompleteness (window, damaged, complete) is reported apart from the viewer's own
// projection omissions (omitted): records its public projection rejected.
export const HistoryObservationSchema = Schema.Struct({
  messages: Schema.mutable(Schema.Array(PublicMessageSchema)),
  criteria: HistoryInputSchema,
  observedAt: Schema.String,
  omitted: Omitted,
  snapshot: SnapshotSchema,
  window: Schema.Literals(HISTORY_WINDOWS),
  /** Unreadable entries the bus met while reading this window. */
  damaged: Count,
  /** The bus's own claim: every matching entry at t, all decoded. */
  complete: Schema.Boolean,
});
export type HistoryObservation = typeof HistoryObservationSchema.Type;

export const PeersObservationSchema = Schema.Struct({
  peers: Schema.mutable(Schema.Array(PublicPeerSchema)),
  observedAt: Schema.String,
  omitted: Omitted,
  snapshot: SnapshotSchema,
  damaged: Count,
  complete: Schema.Boolean,
});
export type PeersObservation = typeof PeersObservationSchema.Type;

/** A reply tree read at an explicit commit of one ledger incarnation. */
export const ThreadInputSchema = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(MAX_ID_LENGTH)),
  ledger: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(MAX_ID_LENGTH)),
  t: Commit,
});
export type ThreadInput = typeof ThreadInputSchema.Type;

export const ThreadObservationSchema = Schema.Struct({
  messages: Schema.mutable(Schema.Array(PublicMessageSchema)),
  request: ThreadInputSchema,
  observedAt: Schema.String,
  omitted: Omitted,
  snapshot: SnapshotSchema,
  /** Replied-to ids that are not entries at t: the bus's answer, not an inference. */
  missingReplyTargets: Strings,
  damaged: Count,
  /** False when the tree has more entries than the viewer read; only the first are here. */
  exhausted: Schema.Boolean,
  complete: Schema.Boolean,
});
export type ThreadObservation = typeof ThreadObservationSchema.Type;

/**
 * A pinned investigation's history criteria: the bus's own echo of `history` arguments
 * without `limit`, for forward message history only. Defaults are present and participants
 * sorted, as the bus echoes them, so the criteria are compared with each page's echo as given.
 */
const InvestigationCriteriaSchema = Schema.Struct({
  participants: HistoryArgs.fields.participants,
  issueRef: HistoryArgs.fields.issueRef,
  prRef: HistoryArgs.fields.prRef,
  fromTs: HistoryArgs.fields.fromTs,
  toTs: HistoryArgs.fields.toTs,
  kinds: Schema.Tuple([Schema.Literal("message")]),
  direction: Schema.Literal("forward"),
});
export type InvestigationCriteria = typeof InvestigationCriteriaSchema.Type;

/** An exact work filter can exhaust the index without proving that every link was indexed. */
export const hasWorkFilter = (criteria: InvestigationCriteria) =>
  criteria.issueRef !== undefined || criteria.prRef !== undefined;

/** One closed reference, taken from an agent's own `bus_run_query` result. */
export const InvestigationReferenceSchema = Schema.Struct({
  name: Schema.Literal("history"),
  catalogueVersion: Commit,
  ledger: Schema.String.check(Schema.isMinLength(1)).check(Schema.isMaxLength(MAX_ID_LENGTH)),
  t: Commit,
  criteria: InvestigationCriteriaSchema,
});
export type InvestigationReference = typeof InvestigationReferenceSchema.Type;

/**
 * The bus decodes continuations of at most MAX_CONTINUATION_LENGTH characters and issues them
 * as `bq1.` and base64url. Only that alphabet is sent, so each character is one serialized
 * byte and the reserved length is the reserved size.
 */
// Effect exports the pattern to JSON Schema only with the Unicode flag.
const CONTINUATION = /^[A-Za-z0-9._-]+$/u;
export const isSupportedContinuation = (value: string) =>
  value.length <= MAX_CONTINUATION_LENGTH && CONTINUATION.test(value);

export const InvestigationPageInputSchema = Schema.Struct({
  reference: InvestigationReferenceSchema,
  cursor: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_CONTINUATION_LENGTH)).check(
      Schema.isPattern(CONTINUATION)
    )
  ),
});
export type InvestigationPageInput = typeof InvestigationPageInputSchema.Type;

/** An entry as the investigation keeps it: its commit, then the public message. */
export const InvestigationEntrySchema = Schema.Struct({
  t: Commit,
  message: PublicMessageSchema,
});
export type InvestigationEntry = typeof InvestigationEntrySchema.Type;

/**
 * One validated investigation page. Entries keep the bus's source order. The page's own
 * claims are passed on unjudged; the browser's traversal decides what they mean together.
 */
export const InvestigationPageSchema = Schema.Struct({
  entries: Schema.mutable(Schema.Array(InvestigationEntrySchema)),
  omitted: Omitted,
  damaged: Count,
  damagedTotal: Count,
  exhausted: Schema.Boolean,
  complete: Schema.Boolean,
  next: Schema.optionalKey(Schema.String),
  currentHeadT: Schema.optionalKey(Commit),
});
export type InvestigationPage = typeof InvestigationPageSchema.Type;

/** The identity fields a page is checked on, in the order they are checked. */
export const IDENTITY_FIELDS = [
  "name",
  "catalogueVersion",
  "ledger",
  "t",
  "criteria",
  "limit",
] as const;
export type IdentityField = (typeof IDENTITY_FIELDS)[number];

const decodeReference = Schema.decodeUnknownOption(InvestigationReferenceSchema);
const decodeHistoryArgs = Schema.decodeUnknownOption(HistoryArgs);

export type ReferenceCheck =
  { readonly reference: InvestigationReference } | { readonly refused: "unsupported" | "invalid" };

/**
 * A pinned reference, accepted only in the bus's own echoed form: criteria the shared
 * definition accepts and leaves unchanged when it normalises them. A reference that is valid
 * except for its kinds or direction is unsupported; anything else is invalid.
 */
export const checkReference = (value: unknown): ReferenceCheck =>
  guarded((): ReferenceCheck => {
    if (!isRecord(value)) return { refused: "invalid" };
    const criteria = own(value, "criteria");
    const decoded = decodeHistoryArgs(criteria, { onExcessProperty: "error" });
    if (Option.isNone(decoded) || Object.hasOwn(decoded.value, "limit")) {
      return { refused: "invalid" };
    }
    const normalized = canonicalHistoryCriteria(decoded.value);
    if ("problem" in normalized) return { refused: "invalid" };
    const echoed = normalized.criteria;
    if (canonical(echoed) !== canonical(decoded.value)) return { refused: "invalid" };
    const reference = decodeReference(value, { onExcessProperty: "error" });
    if (Option.isSome(reference)) return { reference: reference.value };
    const forward = { ...echoed, kinds: ["message"], direction: "forward" };
    return Option.isSome(
      decodeReference({ ...value, criteria: forward }, { onExcessProperty: "error" })
    )
      ? { refused: "unsupported" }
      : { refused: "invalid" };
  });
