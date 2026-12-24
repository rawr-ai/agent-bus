import { LedgerError } from "@agent-bus/protocol/errors";
import { MessageJson } from "@agent-bus/protocol/messages";
import { type BulletinScope, OperationId } from "@agent-bus/protocol/orientation";
import { Context, Effect, Schema } from "effect";
import { type Ledger, messageIri } from "../../../../../../src/Ledger.ts";
import { QueryGateway } from "../../../../../../src/Query.ts";
import { canonicalJson } from "../../model/policy/canonical";
import {
  type BulletinRecord,
  BulletinRecord as BulletinRecordSchema,
  type DirectoryRecord,
  DirectoryRecord as DirectoryRecordSchema,
  OrientationIntent,
} from "../../model/policy/orientation-records";
import {
  BULLETIN_BODY_BYTES,
  bulletinFits,
  DIRECTORY_METADATA_BYTES,
  jsonBytes,
  normalizeAudience,
  normalizeDirectory,
  textBytes,
  utcInstant,
} from "../../model/policy/orientation-rules";
import {
  DAMAGE_MESSAGE,
  type DesignationScope,
  OrientationRecords,
  type OrientationStore,
  type Revision,
  revisionIri,
  scopeIri,
  witnessIri,
} from "../../model/policy/orientation-store";
import { makePublicationStore } from "./publication";

type Gateway = Context.Service.Shape<typeof QueryGateway>;
type RecordValue = DirectoryRecord | BulletinRecord;

const damaged = () => new LedgerError({ message: DAMAGE_MESSAGE });
const SomeStrings = Schema.Array(Schema.Tuple([Schema.String]));
const ScopeRows = Schema.Array(
  Schema.Tuple([
    Schema.String,
    Schema.NullOr(Schema.String),
    Schema.NullOr(Schema.String),
    Schema.NullOr(Schema.String),
  ])
);
const RevisionRows = Schema.Array(
  Schema.Tuple([Schema.NullOr(Schema.String), Schema.String, Schema.NullOr(Schema.String)])
);
const StoredRecord = Schema.fromJsonString(
  Schema.Union([DirectoryRecordSchema, BulletinRecordSchema])
);
const decodeRecord = Schema.decodeUnknownEffect(StoredRecord, { onExcessProperty: "error" });
const validOperation = Schema.is(OperationId);
const WitnessRows = Schema.Array(Schema.Tuple([Schema.String, Schema.String, Schema.String]));
const decodeIntent = Schema.decodeUnknownEffect(Schema.fromJsonString(OrientationIntent), {
  onExcessProperty: "error",
});

const agrees = (record: RecordValue, intent: typeof OrientationIntent.Type) => {
  if (record.publisher !== intent.publisher) return false;
  if (record.kind === "directory") {
    return (
      intent.action === "replace" &&
      canonicalJson(intent.scope) ===
        canonicalJson({ kind: "directory", directory: record.directory.id }) &&
      canonicalJson(intent.directory) === canonicalJson(record.directory) &&
      canonicalJson(intent.audience) === canonicalJson(record.audience)
    );
  }
  if (
    intent.action === "replace" ||
    intent.action !== record.action ||
    canonicalJson(intent.scope) !== canonicalJson(record.scope) ||
    intent.body !== record.body ||
    intent.expiresAt !== record.expiresAt
  )
    return false;
  if (intent.action === "withdraw") return "previous" in intent.audience;
  if (record.scope.kind === "programme") {
    return (
      "programme" in intent.audience && canonicalJson(record.audience) === canonicalJson(["*"])
    );
  }
  if (!("concernTopic" in intent.audience)) return false;
  const topics = record.audience.filter((entry) => entry.startsWith("#"));
  const direct = record.audience.filter((entry) => !entry.startsWith("#"));
  return (
    topics.length === 1 &&
    !direct.includes("*") &&
    canonicalJson(direct) === canonicalJson(intent.audience.recipients)
  );
};

/** Read the current pointer once, refusing a partially damaged scope instead of guessing absence. */
const pointerAt = (gateway: Gateway, t: number, scope: DesignationScope) =>
  Effect.gen(function* () {
    const id = scopeIri(scope);
    const values = yield* gateway
      .jsonld(t, {
        select: ["?kind", "?directory", "?concern", "?revision"],
        where: [
          { "@id": id, "bus:scopeKind": "?kind" },
          ["optional", { "@id": id, "bus:directory": "?directory" }],
          ["optional", { "@id": id, "bus:concern": "?concern" }],
          ["optional", { "@id": id, "bus:currentRevision": "?revision" }],
        ],
      })
      .pipe(
        Effect.flatMap((rows) =>
          Schema.decodeUnknownEffect(ScopeRows)(rows).pipe(Effect.mapError(damaged))
        )
      );
    if (values.length > 1) return yield* damaged();
    if (values.length === 1) {
      const [kind, directory, concern, revision] = values[0] ?? [];
      if (
        kind !== scope.kind ||
        directory !== (scope.kind === "programme" ? null : scope.directory) ||
        concern !== (scope.kind === "concern" ? scope.concern : null) ||
        revision === undefined ||
        revision === null ||
        !validOperation(revision) ||
        revision !== revision.toLowerCase()
      ) {
        return yield* damaged();
      }
      return revision;
    }
    const any = yield* gateway.jsonld(t, {
      select: ["?predicate"],
      where: { "@id": id, "?predicate": "?object" },
      limit: 1,
    });
    if (!Array.isArray(any) || any.length > 0) return yield* damaged();
    return undefined;
  });

/** Read an immutable revision, including its scope and original notification link. */
export const revisionAt = (
  gateway: Gateway,
  t: number,
  scope: DesignationScope,
  revision: string
) =>
  Effect.gen(function* () {
    const id = revisionIri(revision);
    const rows = yield* gateway
      .jsonld(t, {
        select: ["?scope", "?record", "?notification"],
        where: [
          { "@id": id, "bus:record": "?record" },
          ["optional", { "@id": id, "bus:scope": "?scope" }],
          ["optional", { "@id": id, "bus:notification": "?notification" }],
        ],
      })
      .pipe(
        Effect.flatMap((rows) =>
          Schema.decodeUnknownEffect(RevisionRows)(rows).pipe(Effect.mapError(damaged))
        )
      );
    if (rows.length === 0) {
      const any = yield* gateway.jsonld(t, {
        select: ["?predicate"],
        where: { "@id": id, "?predicate": "?object" },
        limit: 1,
      });
      if (Array.isArray(any) && any.length === 0) return undefined;
      return yield* damaged();
    }
    if (rows.length !== 1) return yield* damaged();
    const [storedScope, json, notification] = rows[0] ?? [];
    if (storedScope === null || storedScope === undefined || json === undefined)
      return yield* damaged();
    const record = yield* decodeRecord(json).pipe(Effect.mapError(damaged));
    const recordScope: DesignationScope =
      record.kind === "directory"
        ? { kind: "directory", directory: record.directory.id }
        : record.scope;
    if (storedScope !== scopeIri(recordScope)) return yield* damaged();
    if (notification !== messageIri(record.notification) || !utcInstant(record.publishedAt)) {
      return yield* damaged();
    }
    const witnesses = yield* gateway
      .jsonld(t, {
        select: ["?intent", "?revision", "?notification"],
        where: {
          "@id": witnessIri(revision),
          "@type": "bus:OrientationWitness",
          "bus:intent": "?intent",
          "bus:revision": "?revision",
          "bus:notification": "?notification",
        },
      })
      .pipe(
        Effect.flatMap((rows) =>
          Schema.decodeUnknownEffect(WitnessRows)(rows).pipe(Effect.mapError(damaged))
        )
      );
    if (witnesses.length !== 1) return yield* damaged();
    const [intentJson, witnessRevision, witnessNotification] = witnesses[0] ?? [];
    if (
      intentJson === undefined ||
      witnessRevision !== revision ||
      witnessNotification !== notification
    )
      return yield* damaged();
    const intent = yield* decodeIntent(intentJson).pipe(Effect.mapError(damaged));
    if (
      canonicalJson(intent) !== intentJson ||
      (intent.expected !== null && intent.expected !== intent.expected.toLowerCase()) ||
      !agrees(record, intent)
    )
      return yield* damaged();
    const messages = yield* gateway
      .jsonld(t, {
        select: ["?json"],
        where: { "@id": messageIri(record.notification), "bus:json": "?json" },
      })
      .pipe(
        Effect.flatMap((rows) =>
          Schema.decodeUnknownEffect(SomeStrings)(rows).pipe(Effect.mapError(damaged))
        )
      );
    if (messages.length !== 1) return yield* damaged();
    const message = yield* Schema.decodeUnknownEffect(MessageJson)(messages[0]?.[0]).pipe(
      Effect.mapError(damaged)
    );
    if (
      message.kind !== "message" ||
      message.id !== record.notification ||
      message.from !== record.publisher ||
      message.ts !== record.publishedAt ||
      canonicalJson(message.to) !== canonicalJson(record.audience)
    ) {
      return yield* damaged();
    }
    const audience = yield* normalizeAudience(record.audience).pipe(Effect.mapError(damaged));
    if (canonicalJson(audience) !== canonicalJson(record.audience)) return yield* damaged();
    if (record.kind === "directory") {
      const normalized = yield* normalizeDirectory(record.directory).pipe(Effect.mapError(damaged));
      if (canonicalJson(record.directory) !== canonicalJson(normalized)) return yield* damaged();
      if (
        audience.length === 0 ||
        jsonBytes({
          publisher: record.publisher,
          publishedAt: record.publishedAt,
          notification: record.notification,
          audience,
        }) > DIRECTORY_METADATA_BYTES
      ) {
        return yield* damaged();
      }
    } else {
      if (
        (record.scope.kind === "programme" && canonicalJson(audience) !== canonicalJson(["*"])) ||
        !bulletinFits(record, revision, Date.parse(record.publishedAt)) ||
        (record.action === "publish" &&
          (record.body === undefined || textBytes(record.body) > BULLETIN_BODY_BYTES)) ||
        (record.action === "withdraw" &&
          (record.body !== undefined || record.expiresAt !== undefined)) ||
        (record.expiresAt !== undefined && !utcInstant(record.expiresAt))
      ) {
        return yield* damaged();
      }
    }
    return canonicalJson(recordScope) === canonicalJson(scope)
      ? { revision, value: record }
      : undefined;
  });

export const directoryAt = (gateway: Gateway, t: number, directory: string) =>
  Effect.gen(function* () {
    const scope = { kind: "directory" as const, directory };
    const pointer = yield* pointerAt(gateway, t, scope);
    if (pointer === undefined) return undefined;
    const record = yield* revisionAt(gateway, t, scope, pointer);
    if (record === undefined || record.value.kind !== "directory") return yield* damaged();
    return { revision: record.revision, value: record.value } satisfies Revision<DirectoryRecord>;
  });

export const bulletinAt = (gateway: Gateway, t: number, scope: BulletinScope) =>
  Effect.gen(function* () {
    const pointer = yield* pointerAt(gateway, t, scope);
    if (pointer === undefined) return undefined;
    const record = yield* revisionAt(gateway, t, scope, pointer);
    if (record === undefined || record.value.kind !== "bulletin") return yield* damaged();
    return { revision: record.revision, value: record.value } satisfies Revision<BulletinRecord>;
  });

/** Publisher reads use the writer gateway. Historical queries pass their own
 * snapshot-bound gateway to the same record readers above. */
export function makeOrientationStore(
  ledger: Ledger["Service"],
  gateway: Gateway
): OrientationStore {
  return {
    ...makePublicationStore(ledger),
    pin: gateway.pin,
    directoryAt: (t: number, directory: string) => directoryAt(gateway, t, directory),
    revisionAt: (t: number, scope: DesignationScope, revision: string) =>
      revisionAt(gateway, t, scope, revision),
  };
}

export const records = OrientationRecords.of({ directoryAt, bulletinAt });
