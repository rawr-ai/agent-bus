import { InvalidQuery } from "@agent-bus/protocol/errors";
import { topicName } from "@agent-bus/protocol/identity";
import type { Directory } from "@agent-bus/protocol/orientation";
import { Effect } from "effect";
import { compare } from "./canonical";
import { isAbsoluteCheckout, normalizeCheckout } from "./checkout";
import type { BulletinRecord } from "./orientation-records";

export const DIRECTORY_BYTES = 16_384;
export const DIRECTORY_METADATA_BYTES = 4_096;
export const BULLETIN_BODY_BYTES = 4_096;
export const BULLETIN_UNIT_BYTES = 16_384;

const invalid = (message: string) => new InvalidQuery({ message });
const uniqueSorted = (values: ReadonlyArray<string>) => [...new Set(values)].sort(compare);
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
export const textBytes = (value: string) => Buffer.byteLength(value, "utf8");

/** Project one designated bulletin at an evaluation time, with full content only when selected. */
export const bulletinView = (
  revision: { readonly revision: string; readonly value: BulletinRecord } | undefined,
  time: number,
  full: boolean
) => {
  if (revision === undefined) return { state: "MISSING" as const };
  const { value } = revision;
  const state =
    value.action === "withdraw"
      ? ("WITHDRAWN" as const)
      : value.expiresAt !== undefined && time >= Date.parse(value.expiresAt)
        ? ("EXPIRED" as const)
        : ("CURRENT" as const);
  if (!full) {
    return {
      state,
      revision: revision.revision,
      ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }),
    };
  }
  return {
    state,
    revision: revision.revision,
    publisher: value.publisher,
    publishedAt: value.publishedAt,
    notification: value.notification,
    audience: value.audience,
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }),
    ...(value.body === undefined ? {} : { body: value.body }),
  };
};

/** Both the immutable record and its complete public projection must fit as whole units. */
export const bulletinFits = (record: BulletinRecord, revision: string, time: number) => {
  const expiry = record.expiresAt === undefined ? undefined : Date.parse(record.expiresAt);
  const times = expiry === undefined ? [time] : [time, expiry - 1, expiry];
  return (
    jsonBytes(record) <= BULLETIN_UNIT_BYTES &&
    times.every(
      (at) => jsonBytes(bulletinView({ revision, value: record }, at, true)) <= BULLETIN_UNIT_BYTES
    )
  );
};

/** Directory definitions and aliases are sets; reference order remains meaningful. */
export const normalizeDirectory = (directory: Directory) =>
  Effect.gen(function* () {
    if (directory.aliases.some((alias) => !isAbsoluteCheckout(alias) || alias.trim() !== alias)) {
      return yield* invalid("Directory aliases must be absolute paths without outer whitespace.");
    }
    const concerns = [...directory.concerns];
    if (new Set(concerns.map(({ id }) => id)).size !== concerns.length) {
      return yield* invalid("Concern ids must be unique within a directory.");
    }
    const normalized = [];
    for (const concern of concerns) {
      const topic = topicName(concern.topic);
      if (topic === undefined) return yield* invalid(`Concern ${concern.id} has an invalid topic.`);
      const { references, ...rest } = concern;
      normalized.push({
        ...rest,
        topic,
        ...(references === undefined || references.length === 0 ? {} : { references }),
      });
    }
    const { references, ...rest } = directory;
    const result = {
      ...rest,
      ...(references === undefined || references.length === 0 ? {} : { references }),
      aliases: uniqueSorted(directory.aliases.map(normalizeCheckout)),
      concerns: normalized.sort((a, b) => compare(a.id, b.id)),
    };
    if (jsonBytes(result) > DIRECTORY_BYTES) {
      return yield* invalid(`The directory exceeds ${DIRECTORY_BYTES} UTF-8 bytes.`);
    }
    return result;
  });

/** Publish recipients are literal; rejecting malformed tokens never silently changes delivery. */
export const normalizeAudience = (
  values: ReadonlyArray<string>,
  directOnly = false
): Effect.Effect<Array<string>, InvalidQuery> => {
  if (
    values.some(
      (value) =>
        value === "" ||
        value.trim() !== value ||
        (value.startsWith("#") && topicName(value) !== value.slice(1)) ||
        (directOnly && (value === "*" || value.startsWith("#")))
    )
  ) {
    return Effect.fail(invalid("The audience contains a malformed or disallowed recipient."));
  }
  return Effect.succeed(uniqueSorted(values));
};

/** Reject normalized invalid calendar dates, not only strings Date.parse accepts. */
export const utcInstant = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return false;
  const instant = Date.parse(value);
  return (
    Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 19) === value.slice(0, 19)
  );
};
