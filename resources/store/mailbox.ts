import { Schema } from "effect";

// Shapes passed across the ledger port. The Bus maps intents to stored facts
// and decides which positions and transitions are valid at a given cut.
const Operation = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
);
const Position = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)
);
const Reference = Schema.String.check(Schema.isPattern(/^v1:[0-9a-f]{64}$/));
const Capture = Schema.Struct({ incarnation: Schema.String, head: Position });
const LegacySource = Schema.Struct({
  cut: Capture,
  presenceRef: Reference,
  installationRef: Reference,
});
const LegacyVacancy = Schema.Struct({
  cut: Capture,
  presenceRef: Reference,
  runRef: Reference,
  holderRef: Reference,
  noFiles: Schema.Boolean,
});

/** A reset written in the same transaction as the presence that starts it. */
export const MailboxStart = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("start"),
  operation: Operation,
  address: Schema.String,
  run: Schema.String,
  origin: Schema.Literals(["join", "replay", "import", "reconcile", "restart", "vacancy"]),
  position: Position,
  legacySource: Schema.optionalKey(LegacySource),
});

/** An import could not establish a position; it must never be treated as an empty mailbox. */
export const MailboxUnresolved = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("unresolved"),
  operation: Operation,
  address: Schema.String,
  reason: Schema.Literals([
    "missing",
    "conflict",
    "stale",
    "unreadable",
    "unattributable",
    "ahead",
    "wrong-incarnation",
  ]),
  vacant: Schema.optionalKey(LegacyVacancy),
});

/** A raw storage fact, not an authorization or proof that this range was served. */
export const MailboxAck = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("ack"),
  operation: Operation,
  address: Schema.String,
  mode: Schema.Literals(["read", "checkpoint"]),
  run: Schema.String,
  from: Position,
  through: Position,
  dataCut: Schema.Struct({ incarnation: Schema.String, head: Position }),
  subscription: Schema.Struct({
    presenceId: Schema.String.check(Schema.isMinLength(1)),
    topicsDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  }),
  servedCount: Position,
  servedDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  carrierBytes: Position,
});

export type MailboxStart = typeof MailboxStart.Type;
export type MailboxUnresolved = typeof MailboxUnresolved.Type;
export type MailboxAck = typeof MailboxAck.Type;

const MailboxKey = Schema.String.check(Schema.isPattern(/^urn:agent-bus:mailbox:[0-9a-f]{64}$/));
const Previous = Schema.NullOr(Operation);
const MailboxFactStart = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("start"),
  operation: Operation,
  mailbox: MailboxKey,
  previous: Previous,
  runRef: Reference,
  origin: MailboxStart.fields.origin,
  position: Position,
  legacySource: MailboxStart.fields.legacySource,
});
const MailboxFactUnresolved = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("unresolved"),
  operation: Operation,
  mailbox: MailboxKey,
  previous: Previous,
  reason: MailboxUnresolved.fields.reason,
  vacant: MailboxUnresolved.fields.vacant,
});
const MailboxFactAck = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("ack"),
  operation: Operation,
  mailbox: MailboxKey,
  previous: Previous,
  mode: MailboxAck.fields.mode,
  runRef: Reference,
  from: Position,
  through: Position,
  dataCut: MailboxAck.fields.dataCut,
  subscription: Schema.Struct({
    presenceRef: Reference,
    topicsDigest: MailboxAck.fields.subscription.fields.topicsDigest,
  }),
  servedCount: Position,
  servedDigest: MailboxAck.fields.servedDigest,
  carrierBytes: Position,
});
export const MailboxFact = Schema.Union([MailboxFactStart, MailboxFactUnresolved, MailboxFactAck]);
export type MailboxFact = typeof MailboxFact.Type;

export interface StoredMailboxRecord {
  readonly record: MailboxFact;
  readonly t: number;
}

export type MailboxState =
  | { readonly status: "ABSENT" }
  | {
      readonly status: "UNRESOLVED";
      readonly reason: MailboxUnresolved["reason"];
      readonly current: StoredMailboxRecord;
    }
  | {
      readonly status: "FOUND";
      readonly position: number;
      readonly initialT: number;
      /** A guarded read omits this while an issue is open. Null means verified first absence. */
      readonly dispatchRevision?: string | null;
      readonly current: StoredMailboxRecord;
    };
