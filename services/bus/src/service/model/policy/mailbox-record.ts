import type { Pin } from "@agent-bus/store/contract";
import {
  MailboxAck,
  MailboxFact,
  MailboxStart,
  type MailboxState,
  MailboxUnresolved,
} from "@agent-bus/store/mailbox";
import { Option, Schema } from "effect";

/** The address itself, rather than a projected property, identifies its mailbox. */
export const mailboxIri = (address: string): string =>
  `urn:agent-bus:mailbox:${new Bun.CryptoHasher("sha256").update(Buffer.from(address, "utf16le")).digest("hex")}`;

/** Each operation has its own immutable receipt; it is not a mailbox head pointer. */
export const mailboxReceiptIri = (operation: string): string =>
  `urn:agent-bus:mailbox-receipt:${operation}`;

/** Versioned, domain-separated references preserve exact JavaScript UTF-16 code units. */
const identityRef = (
  domain: "run" | "presence" | "installation" | "holder",
  value: string
): string =>
  `v1:${new Bun.CryptoHasher("sha256")
    .update(`agent-bus:mailbox-ref:v1:${domain}\0`, "utf8")
    .update(Buffer.from(value, "utf16le"))
    .digest("hex")}`;
export const mailboxRunRef = (run: string): string => identityRef("run", run);
export const mailboxPresenceRef = (id: string): string => identityRef("presence", id);
export const mailboxInstallationRef = (id: string): string => identityRef("installation", id);
export const mailboxHolderRef = (runtime: string, session: string) =>
  identityRef("holder", JSON.stringify([runtime, session]));

/** The exact ordered-ID digest retained with a read or an empty checkpoint. */
export const mailboxServedDigest = (ids: ReadonlyArray<string>): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(ids), "utf8").digest("hex");

/** Digest of the exact ordered topics in the referenced presence. */
export const mailboxTopicsDigest = (topics: ReadonlyArray<string>): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(topics), "utf8").digest("hex");

export const MailboxRecord = Schema.Union([MailboxStart, MailboxUnresolved, MailboxAck]);
export type MailboxRecord = typeof MailboxRecord.Type;

const MailboxFactJson = Schema.fromJsonString(MailboxFact);
export const encodeMailboxFact = Schema.encodeSync(MailboxFactJson);
const decodeFact = Schema.decodeUnknownOption(MailboxFactJson, { onExcessProperty: "error" });
export const decodeMailboxFact = (input: unknown) =>
  Option.filter(
    decodeFact(input),
    (fact) => typeof input === "string" && encodeMailboxFact(fact) === input
  );

/** The sole logical-intent to compact immutable-receipt mapping. */
export const mailboxFactOf = (record: MailboxRecord, previous: string | null): MailboxFact => {
  const base = {
    version: 1 as const,
    kind: record.kind,
    operation: record.operation,
    mailbox: mailboxIri(record.address),
    previous,
  };
  switch (record.kind) {
    case "unresolved":
      return {
        ...base,
        kind: record.kind,
        reason: record.reason,
        ...(record.vacant === undefined ? {} : { vacant: record.vacant }),
      };
    case "start":
      return {
        ...base,
        kind: record.kind,
        runRef: mailboxRunRef(record.run),
        origin: record.origin,
        position: record.position,
        ...(record.legacySource === undefined ? {} : { legacySource: record.legacySource }),
      };
    case "ack":
      return {
        ...base,
        kind: record.kind,
        mode: record.mode,
        runRef: mailboxRunRef(record.run),
        from: record.from,
        through: record.through,
        dataCut: record.dataCut,
        subscription: {
          presenceRef: mailboxPresenceRef(record.subscription.presenceId),
          topicsDigest: record.subscription.topicsDigest,
        },
        servedCount: record.servedCount,
        servedDigest: record.servedDigest,
        carrierBytes: record.carrierBytes,
      };
  }
};

/** Compare full caller intent without treating a historical result as new authorization. */
export const mailboxIntentMatches = (record: MailboxRecord, fact: MailboxFact): boolean =>
  encodeMailboxFact(mailboxFactOf(record, fact.previous)) === encodeMailboxFact(fact);

/** Intrinsic current-receipt checks; predecessor history and served membership are separate. */
export const validMailboxFactAt = (fact: MailboxFact, t: number, incarnation: string): boolean => {
  if (!Number.isSafeInteger(t) || t < 1 || fact.previous === fact.operation) return false;
  const captured = (proof: { cut: Pin; presenceRef: string }) =>
    proof.cut.incarnation === incarnation &&
    proof.cut.head >= 1 &&
    proof.cut.head < t &&
    proof.presenceRef !== mailboxPresenceRef("");
  if (fact.kind === "unresolved")
    return (
      fact.previous === null &&
      (fact.vacant === undefined ||
        ((!fact.vacant.noFiles || fact.reason === "missing") &&
          captured(fact.vacant) &&
          fact.vacant.runRef !== mailboxRunRef("")))
    );
  if (fact.runRef === mailboxRunRef("")) return false;
  if (fact.kind === "start") {
    return (
      fact.position < t &&
      (fact.origin !== "replay" || fact.position === 0) &&
      (fact.origin !== "import" || fact.previous === null) &&
      (fact.legacySource === undefined ||
        (fact.origin === "import" &&
          captured(fact.legacySource) &&
          fact.position <= fact.legacySource.cut.head &&
          fact.legacySource.installationRef !== mailboxInstallationRef(""))) &&
      ((fact.origin !== "reconcile" && fact.origin !== "restart" && fact.origin !== "vacancy") ||
        fact.previous !== null)
    );
  }
  return (
    fact.previous !== null &&
    fact.subscription.presenceRef !== mailboxPresenceRef("") &&
    fact.from < fact.through &&
    fact.through <= fact.dataCut.head &&
    fact.dataCut.head < t &&
    fact.dataCut.incarnation === incarnation &&
    (fact.mode === "read"
      ? fact.servedCount > 0 && fact.carrierBytes > 0
      : fact.servedCount === 0 &&
        fact.carrierBytes === 0 &&
        fact.servedDigest === mailboxServedDigest([]))
  );
};

export const canStartVacancy = (
  state: MailboxState,
  runtime: string,
  session: string | undefined
) => {
  const record = state.status === "UNRESOLVED" ? state.current.record : undefined;
  return (
    record?.kind === "unresolved" &&
    record.vacant !== undefined &&
    session !== undefined &&
    (record.vacant.noFiles || record.vacant.holderRef !== mailboxHolderRef(runtime, session))
  );
};

/** Admission stores also enforce the predecessor kind; only Bus decides whose current holding it is. */
export const admitsMailboxStart = (
  state: MailboxState,
  start: MailboxStart,
  head: number,
  holder: { readonly runtime: string; readonly session?: string } | undefined
) => {
  if (start.origin === "restart") return state.status === "UNRESOLVED" && start.position === head;
  if (start.origin === "vacancy")
    return (
      holder !== undefined &&
      canStartVacancy(state, holder.runtime, holder.session) &&
      start.position === head
    );
  if (state.status !== "UNRESOLVED") return true;
  return (
    start.origin === "replay" &&
    start.position === 0 &&
    state.current.record.kind === "unresolved" &&
    state.current.record.vacant?.noFiles === true
  );
};
