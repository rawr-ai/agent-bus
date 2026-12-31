import type { AddressPermits } from "@agent-bus/coordination/contract";
import { InvalidQuery } from "@agent-bus/protocol/errors";
import { Message } from "@agent-bus/protocol/messages";
import {
  type BulletinScope,
  type BulletinUpdate,
  type DirectoryUpdate,
} from "@agent-bus/protocol/orientation";
import type { Pin } from "@agent-bus/store/contract";
import { Clock, Effect } from "effect";
import type { Ownership } from "../../../../model/policy";
import { canonicalJson } from "../../../../model/policy/canonical";
import {
  admitEntry,
  type EntryOrigin,
  originFields,
} from "../../../../model/policy/entry-admission";
import {
  type BulletinRecord,
  type DirectoryRecord,
} from "../../../../model/policy/orientation-records";
import {
  BULLETIN_BODY_BYTES,
  BULLETIN_UNIT_BYTES,
  bulletinFits,
  DIRECTORY_METADATA_BYTES,
  jsonBytes,
  normalizeAudience,
  normalizeDirectory,
  textBytes,
  utcInstant,
} from "../../../../model/policy/orientation-rules";
import type {
  DesignationResult,
  OrientationStore,
} from "../../../../model/policy/orientation-store";
import { bulletinIntent, directoryIntent } from "./intent";

const invalid = (message: string) => new InvalidQuery({ message });

const directoryScope = (directory: string) => ({ kind: "directory" as const, directory });

const receipt = (message: Message) =>
  message.kind !== "message"
    ? undefined
    : {
        id: message.id,
        ts: message.ts,
        from: message.from,
        to: [...message.to],
        kind: "message" as const,
        body: message.body,
        ...(message.subject === undefined ? {} : { subject: message.subject }),
        ...(message.origin === undefined
          ? {}
          : {
              origin: {
                host: message.origin.host,
                ...(message.origin.cwd === undefined ? {} : { cwd: message.origin.cwd }),
                ...(message.origin.repo === undefined ? {} : { repo: message.origin.repo }),
                ...(message.origin.branch === undefined ? {} : { branch: message.origin.branch }),
              },
            }),
      };

const publicOutcome = (result: DesignationResult, operation: string, expected: string | null) => {
  if (result.status !== "APPLIED") return { ...result, operation, expected };
  const notification = receipt(result.notification);
  return notification === undefined
    ? { status: "UNKNOWN" as const, operation, expected }
    : { ...result, notification, operation, expected };
};

const replay = (store: OrientationStore, operation: string, intent: string) =>
  Effect.gen(function* () {
    const witness = yield* store.readWitness(operation);
    switch (witness.status) {
      case "FOUND":
        if (witness.intent !== intent)
          return { status: "IDENTITY_MISMATCH" as const, cut: witness.cut };
        const notification = receipt(witness.notification);
        return notification === undefined
          ? { status: "UNKNOWN" as const }
          : {
              status: "APPLIED" as const,
              revision: witness.revision,
              notification,
              cut: witness.cut,
            };
      case "ABSENT":
        return undefined;
      case "MALFORMED":
      case "UNAVAILABLE":
        return { status: "UNKNOWN" as const };
    }
  });

const prepare = (operation: string, expected: string | null) => ({
  operation: operation.toLowerCase(),
  expected: expected?.toLowerCase() ?? null,
});

const liveDirectory = (store: OrientationStore, pin: Pin, scope: BulletinScope) =>
  Effect.gen(function* () {
    if (scope.kind === "programme") return undefined;
    const directory = yield* store.directoryAt(pin.head, scope.directory);
    const concern = directory?.value.directory.concerns.find((entry) => entry.id === scope.concern);
    if (directory === undefined || concern === undefined) {
      return yield* invalid(
        "The concern is not registered in the current directory; nothing was written."
      );
    }
    return { directory, concern };
  });

export function makeDesignation(
  { owned, local }: Pick<Ownership, "owned" | "local">,
  permits: Pick<AddressPermits, "claiming">,
  store: OrientationStore,
  originFor: EntryOrigin
) {
  /** Register or replace a directory under the publisher's existing ownership lock. */
  const updateDirectory = (input: DirectoryUpdate) =>
    Effect.gen(function* () {
      const { operation, expected } = prepare(input.operation, input.expected);
      const { subscriber: owner, cut } = yield* owned(input.from, input.session);
      const directory = yield* normalizeDirectory(input.directory);
      const audience = yield* normalizeAudience(input.audience);
      if (audience.length === 0)
        return yield* invalid("A directory update requires a nonempty audience.");
      const scope = directoryScope(directory.id);
      const intent = canonicalJson(
        directoryIntent({
          scope,
          expected,
          directory,
          audience,
          publisher: input.from,
        })
      );
      const prior = yield* replay(store, operation, intent);
      if (prior !== undefined) return { ...prior, operation, expected };
      const now = new Date(yield* Clock.currentTimeMillis).toISOString();
      const notification = new Message({
        id: Bun.randomUUIDv7(),
        ts: now,
        from: input.from,
        to: audience,
        kind: "message",
        subject: `Directory ${directory.id} updated`,
        body: `Directory ${directory.id} has a new designated revision. Read it with bus_orient.`,
        ...(yield* originFields(originFor, local, owner)),
      });
      yield* admitEntry(notification);
      const record: DirectoryRecord = {
        kind: "directory",
        directory,
        publisher: input.from,
        publishedAt: now,
        notification: notification.id,
        audience,
      };
      if (
        jsonBytes({
          publisher: record.publisher,
          publishedAt: record.publishedAt,
          notification: record.notification,
          audience,
        }) > DIRECTORY_METADATA_BYTES
      ) {
        return yield* invalid(
          `Directory publication metadata exceeds ${DIRECTORY_METADATA_BYTES} UTF-8 bytes.`
        );
      }
      const result = yield* store.designate(
        {
          scope,
          operation,
          expected,
          intent,
          record: JSON.stringify(record),
          notification,
        },
        cut
      );
      return publicOutcome(result, operation, expected);
    }).pipe(permits.claiming(input.from), Effect.withSpan("Bus.withOwner"));

  /** Publish or withdraw one programme or registered-concern bulletin. */
  const updateBulletin = (input: BulletinUpdate) =>
    Effect.gen(function* () {
      const { operation, expected } = prepare(input.operation, input.expected);
      const { subscriber: owner, cut } = yield* owned(input.from, input.session);
      if (input.action === "withdraw") {
        if (
          expected === null ||
          input.body !== undefined ||
          input.expiresAt !== undefined ||
          input.recipients !== undefined
        ) {
          return yield* invalid(
            "Withdrawal requires a revision and no replacement body, expiry or recipients."
          );
        }
      } else if (
        input.body === undefined ||
        textBytes(input.body) > BULLETIN_BODY_BYTES ||
        (input.expiresAt !== undefined && !utcInstant(input.expiresAt))
      ) {
        return yield* invalid(
          `Publication needs a body of at most ${BULLETIN_BODY_BYTES} UTF-8 bytes and a valid UTC expiry.`
        );
      }
      if (input.scope.kind === "programme" && input.recipients !== undefined) {
        return yield* invalid("Programme bulletins always notify *; do not specify recipients.");
      }
      const recipients =
        input.recipients === undefined
          ? undefined
          : yield* normalizeAudience(input.recipients, true);
      const expiresAt =
        input.expiresAt === undefined ? undefined : new Date(input.expiresAt).toISOString();
      const intent = canonicalJson(
        bulletinIntent({
          action: input.action,
          scope: input.scope,
          expected,
          publisher: input.from,
          body: input.body,
          expiresAt,
          recipients,
        })
      );
      const prior = yield* replay(store, operation, intent);
      if (prior !== undefined) return { ...prior, operation, expected };
      const pin = yield* store.pin;
      const parent =
        input.action === "publish" ? yield* liveDirectory(store, pin, input.scope) : undefined;
      let audience: ReadonlyArray<string>;
      if (input.action === "withdraw") {
        if (expected === null) return yield* invalid("Withdrawal needs an expected revision.");
        const previous = yield* store.revisionAt(pin.head, input.scope, expected);
        if (
          previous === undefined ||
          previous.value.kind !== "bulletin" ||
          previous.value.action !== "publish"
        ) {
          return yield* invalid("The expected revision is not a published bulletin.");
        }
        audience = previous.value.audience;
      } else {
        if (input.scope.kind === "programme") audience = ["*"];
        else {
          if (parent === undefined) return yield* invalid("The concern is not registered.");
          audience = yield* normalizeAudience([`#${parent.concern.topic}`, ...(recipients ?? [])]);
        }
      }
      const now = new Date(yield* Clock.currentTimeMillis).toISOString();
      const notification = new Message({
        id: Bun.randomUUIDv7(),
        ts: now,
        from: input.from,
        to: audience,
        kind: "message",
        subject:
          input.scope.kind === "programme"
            ? "Programme bulletin updated"
            : `Concern ${input.scope.concern} bulletin updated`,
        body: `A ${input.scope.kind} bulletin was ${input.action === "publish" ? "published" : "withdrawn"}. Read its designated state with bus_orient.`,
        ...(yield* originFields(originFor, local, owner)),
      });
      yield* admitEntry(notification);
      const record: BulletinRecord = {
        kind: "bulletin",
        scope: input.scope,
        action: input.action,
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        publisher: input.from,
        publishedAt: now,
        notification: notification.id,
        audience,
      };
      if (!bulletinFits(record, operation, Date.parse(now)))
        return yield* invalid(`The projected bulletin exceeds ${BULLETIN_UNIT_BYTES} UTF-8 bytes.`);
      const result = yield* store.designate(
        {
          scope: input.scope,
          expected,
          operation,
          intent,
          record: JSON.stringify(record),
          notification,
          ...(parent === undefined ? {} : { directoryRevision: parent.directory.revision }),
        },
        cut
      );
      return publicOutcome(result, operation, expected);
    }).pipe(permits.claiming(input.from), Effect.withSpan("Bus.withOwner"));

  return { updateDirectory, updateBulletin };
}
