import {
  BulletinScope,
  Directory,
  DirectoryValue,
  OperationId,
} from "@agent-bus/protocol/orientation";
import { Schema } from "effect";

// Store only the designated fields. A new public projection cannot extend a stored revision.
const { kind, directory, publisher, publishedAt, notification, audience } = DirectoryValue.fields;
const provenance = { publisher, publishedAt, notification, audience };

export const DirectoryRecord = Schema.Struct({ kind, directory, ...provenance });
export type DirectoryRecord = typeof DirectoryRecord.Type;

/** Withdrawals keep their prior audience as a designated tombstone. */
export const BulletinRecord = Schema.Struct({
  kind: Schema.Literal("bulletin"),
  scope: BulletinScope,
  action: Schema.Literals(["publish", "withdraw"]),
  body: Schema.optionalKey(Schema.String),
  expiresAt: Schema.optionalKey(Schema.String),
  ...provenance,
});
export type BulletinRecord = typeof BulletinRecord.Type;

/** The canonical semantic identity stored in an operation witness. */
export const OrientationIntent = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("replace"),
    scope: Schema.Struct({ kind: Schema.Literal("directory"), directory: Schema.String }),
    expected: Schema.NullOr(OperationId),
    directory: Directory,
    audience: Schema.Array(Schema.String),
    publisher: Schema.String,
  }),
  Schema.Struct({
    action: Schema.Literals(["publish", "withdraw"]),
    scope: BulletinScope,
    expected: Schema.NullOr(OperationId),
    publisher: Schema.String,
    body: Schema.optionalKey(Schema.String),
    expiresAt: Schema.optionalKey(Schema.String),
    audience: Schema.Union([
      Schema.Struct({ previous: Schema.Literal(true) }),
      Schema.Struct({ programme: Schema.Literal(true) }),
      Schema.Struct({
        concernTopic: Schema.Literal(true),
        recipients: Schema.Array(Schema.String),
      }),
    ]),
  }),
]);
export type OrientationIntent = typeof OrientationIntent.Type;
