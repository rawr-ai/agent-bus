import { Schema } from "effect";

export class LedgerError extends Schema.TaggedError<LedgerError>()("LedgerError", {
  message: Schema.String,
}) {}

export class NotJoined extends Schema.TaggedError<NotJoined>()("NotJoined", {
  address: Schema.String,
  message: Schema.String,
}) {}

/** The bus refused a call that isn't from the address's owner; nothing changed. */
export class NotOwner extends Schema.TaggedError<NotOwner>()("NotOwner", {
  address: Schema.String,
  message: Schema.String,
}) {}

/**
 * A join or leave refused at its own commit because the address's presence changed after
 * the state it decided on, while that change doesn't itself refuse the call. Nothing was
 * written; calling again decides against the current state.
 */
export class PresenceConflict extends Schema.TaggedError<PresenceConflict>()("PresenceConflict", {
  address: Schema.String,
  message: Schema.String,
}) {}

/**
 * A query or its arguments were refused before or instead of reading the
 * store: a malformed or forbidden query, a stale cursor, a missing record.
 * The message quotes only the caller's own input.
 */
export class InvalidQuery extends Schema.TaggedError<InvalidQuery>()("InvalidQuery", {
  message: Schema.String,
  code: Schema.optionalKey(
    Schema.Literals(["RANKING_UNAVAILABLE", "STALE_LEDGER", "IDENTITY_MISMATCH"])
  ),
}) {}

/**
 * A ranked search could not hold its selection: the bus's retained selections are at capacity,
 * or one selection exceeds its own bounds. Nothing was returned and no cursor was issued.
 */
export class QueryCapacity extends Schema.TaggedError<QueryCapacity>()("QueryCapacity", {
  message: Schema.String,
}) {}

/** A join's topic list is malformed; no subscription or cursor was changed. */
export class InvalidTopics extends Schema.TaggedError<InvalidTopics>()("InvalidTopics", {
  message: Schema.String,
}) {}

/** Invalid association input is refused before a join changes a cursor or presence. */
export class InvalidAssociations extends Schema.TaggedError<InvalidAssociations>()(
  "InvalidAssociations",
  { message: Schema.String }
) {}
