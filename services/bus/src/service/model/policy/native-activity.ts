import type { Logged } from "@agent-bus/store/contract";
import { Context, Schema } from "effect";
import { messageIri, validEntryId } from "./entry-identity.ts";
import { mailboxReceiptIri } from "./mailbox-record.ts";

/** Native delivery can reuse verified presence and command responses at a confirmed commit. */
export const NativePresenceRead = Context.Reference<boolean>("agent-bus/NativePresenceRead", {
  defaultValue: () => false,
});

const BUS = "https://rawr.ai/ns/agent-bus#";
const TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const STRING = `${XSD}string`;
const literals = new Set(
  ["body", "from", "id", "json", "to", "subject", "host", "cwd", "repo", "branch"].map(
    (key) => BUS + key
  )
);
const canonical = (subject: string, iri: (id: string) => string) => {
  const id = subject.slice(iri("").length);
  return validEntryId(id) && subject === iri(id);
};

const isDelta = Schema.is(
  Schema.Struct({
    "@context": Schema.Record(Schema.String, Schema.Unknown),
    parents: Schema.Tuple([Schema.String]),
    asserts: Schema.Int,
    retracts: Schema.Int,
    flakes: Schema.Array(
      Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String, Schema.Boolean])
    ),
  })
);

/**
 * The caller has already checked t, CID and incarnation. Only a dedicated, unfiltered
 * default graph without reasoning can use this proof. A change outside the two activity
 * relations can still affect the mailbox, its position, and direct eligibility.
 */
export const unchangedActivity = (raw: unknown, parent: string, priorPresence: unknown) => {
  if (
    !isDelta(raw) ||
    Object.keys(raw["@context"]).length !== 0 ||
    raw.parents[0] !== parent ||
    raw.asserts + raw.retracts !== raw.flakes.length
  )
    return false;

  if (raw.asserts === 3 && raw.retracts === 1) {
    // Updating a pointer and inserting its Ack receipt touches no activity predicate.
    let old: string | undefined;
    let next: string | undefined;
    let mailbox: string | undefined;
    let type: string | undefined;
    let record: string | undefined;
    for (const [s, p, value, dt, added] of raw.flakes) {
      if (
        p === `${BUS}mailboxHead` &&
        dt === STRING &&
        /^urn:agent-bus:mailbox:[0-9a-f]{64}$/.test(s)
      ) {
        if ((mailbox !== undefined && mailbox !== s) || !canonical(value, mailboxReceiptIri))
          return false;
        mailbox = s;
        if (added) next = value;
        else old = value;
      } else if (added) {
        if (p === TYPE && dt === "@id" && value === `${BUS}MailboxAck`) type = s;
        else if (p === `${BUS}mailboxRecord` && dt === STRING) record = s;
      }
    }
    return (
      old !== undefined && next !== undefined && old !== next && type === next && record === next
    );
  }

  const subject = raw.flakes[0]?.[0];
  if (
    raw.retracts !== 0 ||
    subject === undefined ||
    !canonical(subject, messageIri) ||
    !Array.isArray(priorPresence) ||
    priorPresence.some((row) => !Array.isArray(row) || row[0] === subject)
  )
    return false;
  const seen = new Set<string>();
  for (const [s, p, value, dt, added] of raw.flakes) {
    if (s !== subject || !added || (p !== `${BUS}to` && seen.has(p))) return false;
    if (
      !(
        (p === TYPE && dt === "@id" && value === `${BUS}Message`) ||
        (p === `${BUS}ts` && dt === `${XSD}dateTime`) ||
        (p === `${BUS}replyTo` && dt === "@id" && canonical(value, messageIri)) ||
        (literals.has(p) && dt === STRING)
      )
    )
      return false;
    seen.add(p);
  }
  return (
    seen.has(TYPE) && ["body", "from", "id", "json", "to", "ts"].every((p) => seen.has(BUS + p))
  );
};

const dated = (at: unknown, head: number) =>
  typeof at === "number" && Number.isSafeInteger(at) && at > 0 && at <= head;

/** Applied only after the complete presence and command decoders have accepted the rows. */
export const datedPresences = (rows: unknown, head: number) =>
  Array.isArray(rows) &&
  rows.every(
    (row) =>
      Array.isArray(row) &&
      typeof row[3] === "string" &&
      row[0] === messageIri(row[3]) &&
      dated(row[1], head) &&
      dated(row[2], head)
  );

export const orderedActivity = (log: ReadonlyArray<Logged>, head: number) => {
  const latest = new Map<string, number>();
  for (const entry of log) {
    if (!dated(entry.t, head)) return false;
    const address = entry.kind === "presence" ? entry.message.from : entry.command.address;
    if (latest.get(address) === entry.t) return false;
    latest.set(address, entry.t);
  }
  return true;
};
