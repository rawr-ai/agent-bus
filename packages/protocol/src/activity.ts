import { Schema } from "effect";
import { OrientationId, Runtime } from "./identity";

/**
 * A scope an address mutes: programme `*` mail, one topic, or the concern topics of a
 * directory, or of one of its concerns, as registered when each message commits.
 */
export const MuteScope = Schema.Union([
  Schema.Struct({ scope: Schema.Literal("programme") }),
  Schema.Struct({ scope: Schema.Literal("topic"), topic: Schema.String }),
  Schema.Struct({ scope: Schema.Literal("directory"), directory: OrientationId }),
  Schema.Struct({
    scope: Schema.Literal("concern"),
    directory: OrientationId,
    concern: OrientationId,
  }),
]);
export type MuteScope = typeof MuteScope.Type;

export const ActivityValue = Schema.Literals(["active", "inactive"]);

/**
 * An owner's command, stored as its own node beside messages: `run` is the holder's run when
 * the call was validated, and `ts` when it was written. The frame's representation has no `ts`,
 * so a command without one still decodes; it only leaves `activeSince` unstated. Legacy readers
 * never see it.
 */
export const AddressCommand = Schema.Struct({
  address: Schema.String,
  runtime: Runtime,
  session: Schema.String,
  run: Schema.String,
  ts: Schema.optionalKey(Schema.String),
  activity: Schema.optionalKey(ActivityValue),
  mutes: Schema.optionalKey(Schema.Array(MuteScope)),
});
export type AddressCommand = typeof AddressCommand.Type;

/**
 * Why activity is unknown: an unreadable direct candidate after the inactive anchor, or a
 * candidate scan that hit its cap or never completed. An unreadable presence or command fails
 * the read instead, since no standing can be established past it.
 */
export const ACTIVITY_REASONS = ["damaged-mail", "incomplete-scan"] as const;
export type ActivityReason = (typeof ACTIVITY_REASONS)[number];
