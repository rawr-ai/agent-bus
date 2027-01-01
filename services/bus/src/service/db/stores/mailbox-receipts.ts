import { LedgerError } from "@agent-bus/protocol/errors";
import { type Message, MessageJson } from "@agent-bus/protocol/messages";
import { isIssueAction } from "@agent-bus/protocol/wake";
import type {
  Admission,
  GuardedSource,
  MailboxReceiptRead,
  MailboxWrite,
  Pin,
} from "@agent-bus/store/contract";
import { literal as literalColumns } from "@agent-bus/store/format";
import type { MailboxAck, MailboxFact, MailboxStart, MailboxState } from "@agent-bus/store/mailbox";
import { expired } from "@agent-bus/store/observation";
import { Effect, Option, Schema } from "effect";
import { storable } from "../../model/policy/entry-admission";
import {
  admitsMailboxStart,
  decodeMailboxFact,
  encodeMailboxFact,
  MailboxRecord as MailboxRecordSchema,
  mailboxFactOf,
  mailboxIntentMatches,
  mailboxIri,
  mailboxReceiptIri,
  validMailboxFactAt,
} from "../../model/policy/mailbox-record.ts";
import { decodeDispatch, dispatchField, dispatchIri, dispatchWhere } from "./dispatch";
import { toGuardedNode } from "./message-entry";
import { type Ownership, predecessor, successor, vacantSuccessor } from "./ownership";

export type ReceiptSource = Pick<
  GuardedSource,
  "instance" | "timeout" | "head" | "incarnation" | "at" | "history" | "update"
> & { readonly ownership: Ownership };

const BUS = "https://rawr.ai/ns/agent-bus#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const marker = "v1";
const literal = (value: string) => ({ "@value": value, "@type": "xsd:string" });
const iri = (value: string) => ({ "@value": value, "@type": "@id" });
const invalid = () => new LedgerError({ message: "Invalid or incomplete mailbox data." });
const replaced = () =>
  new LedgerError({ message: "The mailbox snapshot is unavailable or the ledger was replaced." });
const maybeString = Schema.NullOr(Schema.String);
const maybeInt = Schema.NullOr(Schema.Int);
const maybeBoolean = Schema.NullOr(Schema.Boolean);
const headColumns = [Schema.String, ...literalColumns] as const;
const HeadRows = Schema.Array(Schema.Tuple(headColumns));
// A predicate on the receipt, even dispatchGuard, can never supply a head field.
const emptyHead = [Schema.Null, Schema.Null, Schema.Null, Schema.Null, Schema.Null] as const;
const link = [...emptyHead, Schema.String, Schema.String] as const;
const LinkedRows = Schema.Array(
  Schema.Union([
    Schema.Tuple([...headColumns, ...emptyHead, Schema.Null, Schema.Null, Schema.Null]),
    Schema.Tuple([
      ...link,
      Schema.Literals(["rdf:type", "@type", `${RDF}type`]),
      Schema.String,
      maybeInt,
      Schema.Literal(false),
      Schema.NullOr(Schema.Literal("@id")),
      Schema.Literal(true),
    ]),
    Schema.Tuple([
      ...link,
      Schema.Literals(["bus:mailboxRecord", `${BUS}mailboxRecord`]),
      ...literalColumns,
      Schema.Literal(false),
    ]),
  ])
);
const ReceiptRows = Schema.Array(
  Schema.Tuple([
    maybeString,
    Schema.Unknown,
    maybeString,
    maybeString,
    maybeInt,
    maybeBoolean,
    maybeString,
    maybeInt,
    maybeBoolean,
  ])
);
const EntryRows = Schema.Array(
  Schema.Tuple([
    maybeString,
    maybeString,
    maybeString,
    maybeString,
    maybeInt,
    maybeBoolean,
    maybeString,
    maybeBoolean,
    maybeString,
    maybeBoolean,
    maybeString,
    maybeBoolean,
  ])
);
const KnownRows = Schema.Array(
  Schema.Tuple([
    maybeString,
    maybeString,
    maybeString,
    maybeInt,
    maybeBoolean,
    maybeString,
    maybeBoolean,
    maybeInt,
    maybeInt,
    maybeInt,
    maybeBoolean,
    maybeString,
    maybeBoolean,
    maybeString,
    maybeBoolean,
  ])
);
const AssertionRows = Schema.Array(Schema.Tuple([Schema.String, Schema.Int, Schema.Boolean]));
const decode =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (value: unknown) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(invalid));
const operationPattern = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const operationId = new RegExp(`^${operationPattern}$`);
const validOperation = (value: string) => operationId.test(value);
const receiptPrefix = mailboxReceiptIri("");
const receiptArm = (key: string) => [
  { "@id": key, "bus:mailboxHead": "?ref" },
  ["filter", `(and (isLiteral ?ref) (regex ?ref "^${receiptPrefix}${operationPattern}$"))`],
  ["bind", "?receipt", "(iri ?ref)"],
  ["filter", "(bound ?receipt)"],
  { "@id": "?receipt", "?field": { "@value": "?obj", "@t": "?t" } },
  ["filter", "(>= (coalesce (t ?obj) 0) 0)"],
  ["bind", "?isLit", "(isLiteral ?obj)"],
  ["bind", "?dt", "(datatype ?obj)"],
  ["bind", "?isIri", "(isIRI ?obj)"],
];
const validAddress = (value: string) => {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
};
const recordType = (kind: MailboxFact["kind"]) =>
  kind === "start" ? "Start" : kind === "ack" ? "Ack" : "Unresolved";
const sameType = (value: string | null, kind: MailboxFact["kind"]) =>
  value === `bus:Mailbox${recordType(kind)}` || value === `${BUS}Mailbox${recordType(kind)}`;
const stringType = (value: string | null) => value === "xsd:string" || value === `${XSD}string`;
const messageType = (value: string | null, kind: Message["kind"]) =>
  value === `bus:${kind === "presence" ? "Presence" : "Message"}` ||
  value === `${BUS}${kind === "presence" ? "Presence" : "Message"}`;

type ReceiptNode =
  | { readonly status: "ABSENT" }
  | { readonly status: "MALFORMED" }
  | { readonly status: "FOUND"; readonly record: MailboxFact; readonly t: number };
interface Head {
  readonly dispatch: Parameters<typeof dispatchWhere>[1];
  readonly state: MailboxState;
  readonly markerT: number | null;
  readonly pointerT: number | null;
  readonly operation: string | null;
}

/**
 * One marker and one current reference per address, with immutable operation receipts.
 * This layer enforces storage fences; it does not authorize a holder or prove a served prefix.
 */
export const makeMailboxReceipts = (transport: ReceiptSource) => {
  const bounded = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: transport.timeout,
        orElse: () => expired("state", "The mailbox read timed out."),
      })
    );
  // Return the head that established this cut is still available.
  const present = (cut: Pin) =>
    Effect.gen(function* () {
      if (
        cut.incarnation !== transport.instance ||
        !Number.isSafeInteger(cut.head) ||
        cut.head < 0 ||
        (yield* transport.incarnation) !== cut.incarnation
      )
        return yield* replaced();
      const head = yield* transport.head;
      if (head < cut.head) return yield* replaced();
      return head;
    });
  const predicatesAt = (subject: string, cut: Pin) =>
    transport
      .at(cut.head, {
        select: "?predicate",
        values: [["?subject"], [[iri(subject)]]],
        where: { "@id": "?subject", "?predicate": "?object" },
      })
      .pipe(Effect.flatMap(decode(Schema.Array(Schema.String))));

  /** Snapshot IRI metadata can be zero. The original assertion must still be effective at cut. */
  const effectiveType = (
    kind: "receipt_type" | "message_type",
    subject: string,
    type: string,
    t: number,
    through: number
  ) =>
    transport
      .history(
        t,
        through,
        {
          "@context": { bus: BUS, xsd: XSD, rdf: RDF },
          select: ["?type", "?t", "?asserted"],
          values: [["?subject"], [[iri(subject)]]],
          where: [
            {
              "@id": "?subject",
              "rdf:type": { "@value": "?type", "@t": "?t", "@op": "?asserted" },
            },
          ],
          limit: 2,
        },
        kind
      )
      .pipe(
        Effect.flatMap(decode(AssertionRows)),
        Effect.map(
          (rows) =>
            rows.length === 1 &&
            rows[0]?.[0] === type &&
            rows[0]?.[1] === t &&
            rows[0]?.[2] === true
        )
      );

  /** Only a complete different entry can establish a conflicting intent. */
  const differentEntryTime = (operation: string, cut: Pin) =>
    bounded(
      Effect.gen(function* () {
        yield* present(cut);
        const subject = `urn:agent-bus:message:${operation}`;
        const rows = yield* transport
          .at(cut.head, {
            select: [
              "?type",
              "?id",
              "?from",
              "?json",
              "?t",
              "?literal",
              "?datatype",
              "?idLiteral",
              "?idDatatype",
              "?fromLiteral",
              "?fromDatatype",
              "?typeIri",
            ],
            values: [["?message"], [[iri(subject)]]],
            where: [
              ["optional", { "@id": "?message", "@type": "?type" }],
              ["optional", { "@id": "?message", "bus:id": "?id" }],
              ["optional", { "@id": "?message", "bus:from": "?from" }],
              ["optional", { "@id": "?message", "bus:json": { "@value": "?json", "@t": "?t" } }],
              ["bind", "?literal", "(isLiteral ?json)"],
              ["bind", "?datatype", "(datatype ?json)"],
              ["bind", "?idLiteral", "(isLiteral ?id)"],
              ["bind", "?idDatatype", "(datatype ?id)"],
              ["bind", "?fromLiteral", "(isLiteral ?from)"],
              ["bind", "?fromDatatype", "(datatype ?from)"],
              ["bind", "?typeIri", "(isIRI ?type)"],
            ],
          })
          .pipe(Effect.flatMap(decode(EntryRows)));
        const row = rows.length === 1 ? rows[0] : undefined;
        const message =
          row?.[3] == null
            ? Option.none()
            : Schema.decodeUnknownOption(MessageJson, { onExcessProperty: "error" })(row[3]);
        if (
          row === undefined ||
          row[1] !== operation ||
          row[4] === null ||
          row[4] < 1 ||
          row[4] > cut.head ||
          row[5] !== true ||
          !stringType(row[6]) ||
          row[7] !== true ||
          !stringType(row[8]) ||
          row[9] !== true ||
          !stringType(row[10]) ||
          row[11] !== true ||
          Option.isNone(message) ||
          message.value.id !== operation ||
          message.value.from !== row[2] ||
          (message.value.kind === "presence" && message.value.presence === undefined) ||
          !messageType(row[0], message.value.kind)
        )
          return undefined;
        yield* present(cut);
        return row[4];
      })
    );

  /** Compare a known canonical presence without returning its potentially unbounded JSON. */
  const knownEntry = (
    message: Message,
    json: string,
    cut: Pin,
    expected?: { slot: string; after: number }
  ) =>
    bounded(
      Effect.gen(function* () {
        yield* present(cut);
        const subject = `urn:agent-bus:message:${message.id}`;
        const rows = yield* transport
          .at(cut.head, {
            "@context": { bus: BUS, xsd: XSD, rdf: RDF },
            select: [
              "?id",
              "?type",
              "?from",
              "?t",
              "?literal",
              "?datatype",
              "?matches",
              "?typeT",
              "?idT",
              "?fromT",
              "?idLiteral",
              "?idDatatype",
              "?fromLiteral",
              "?fromDatatype",
              "?typeIri",
            ],
            values: [["?message", "?expected"], [[iri(subject), literal(json)]]],
            where: [
              [
                "optional",
                { "@id": "?message", "rdf:type": { "@value": "?type", "@t": "?typeT" } },
              ],
              ["optional", { "@id": "?message", "bus:id": { "@value": "?id", "@t": "?idT" } }],
              [
                "optional",
                { "@id": "?message", "bus:from": { "@value": "?from", "@t": "?fromT" } },
              ],
              ["optional", { "@id": "?message", "bus:json": { "@value": "?stored", "@t": "?t" } }],
              ["bind", "?literal", "(isLiteral ?stored)"],
              ["bind", "?datatype", "(datatype ?stored)"],
              ["bind", "?matches", "(= ?stored ?expected)"],
              ["bind", "?idLiteral", "(isLiteral ?id)"],
              ["bind", "?idDatatype", "(datatype ?id)"],
              ["bind", "?fromLiteral", "(isLiteral ?from)"],
              ["bind", "?fromDatatype", "(datatype ?from)"],
              ["bind", "?typeIri", "(isIRI ?type)"],
            ],
          })
          .pipe(Effect.flatMap(decode(KnownRows)));
        const row = rows.length === 1 ? rows[0] : undefined;
        if (row === undefined) return { status: "MALFORMED" } as const;
        if (row[0] === null && row[1] === null && row[2] === null && row[3] === null) {
          const predicates = yield* predicatesAt(subject, cut);
          yield* present(cut);
          return predicates.length === 0
            ? ({ status: "ABSENT" } as const)
            : ({ status: "MALFORMED" } as const);
        }
        if (
          row[0] !== message.id ||
          row[1] === null ||
          row[2] === null ||
          row[3] === null ||
          row[3] < 1 ||
          row[3] > cut.head ||
          row[4] !== true ||
          !stringType(row[5]) ||
          row[6] === null ||
          (row[7] !== null && row[7] !== 0 && row[7] !== row[3]) ||
          row[8] !== row[3] ||
          row[9] !== row[3] ||
          row[10] !== true ||
          !stringType(row[11]) ||
          row[12] !== true ||
          !stringType(row[13]) ||
          row[14] !== true
        )
          return { status: "MALFORMED" } as const;
        if (row[7] === null || row[7] === 0) {
          if (!(yield* effectiveType("message_type", subject, row[1], row[3], cut.head)))
            return { status: "MALFORMED" } as const;
        }
        if (row[6]) {
          if (row[2] !== message.from || !messageType(row[1], message.kind)) {
            return { status: "MALFORMED" } as const;
          }
          if (
            message.kind === "presence" &&
            !(yield* transport.ownership.proves(
              message.from,
              message.id,
              row[3],
              cut,
              expected && row[3] > expected.after ? expected.slot : undefined
            ))
          ) {
            return { status: "MALFORMED" } as const;
          }
          yield* present(cut);
          return { status: "SAME", t: row[3] } as const;
        }
        const other = yield* Effect.option(differentEntryTime(message.id, cut));
        if (Option.isNone(other) || other.value !== row[3]) {
          return { status: "MALFORMED" } as const;
        }
        yield* present(cut);
        return { status: "DIFFERENT", t: row[3] } as const;
      })
    );

  const validateReceipt = Effect.fnUntraced(function* (
    operation: string,
    cut: Pin,
    type: string,
    typeT: number | null,
    json: string,
    t: number
  ) {
    const record = decodeMailboxFact(json);
    if (
      Option.isNone(record) ||
      record.value.operation !== operation ||
      !sameType(type, record.value.kind) ||
      t > cut.head ||
      !validMailboxFactAt(record.value, t, cut.incarnation)
    )
      return { status: "MALFORMED" } satisfies ReceiptNode;
    if (typeT === null || typeT === 0) {
      if (!(yield* effectiveType("receipt_type", mailboxReceiptIri(operation), type, t, cut.head)))
        return { status: "MALFORMED" } satisfies ReceiptNode;
    } else if (typeT !== t) return { status: "MALFORMED" } satisfies ReceiptNode;
    return { status: "FOUND", record: record.value, t } satisfies ReceiptNode;
  });

  /** All predicates on one operation node, so extra values cannot be hidden by a selector. */
  const receiptNode = (operation: string, cut: Pin) =>
    Effect.gen(function* () {
      const subject = mailboxReceiptIri(operation);
      const rows = yield* transport
        .at(cut.head, {
          "@context": { bus: BUS, xsd: XSD, rdf: RDF },
          select: [
            "?predicate",
            "?object",
            "?type",
            "?json",
            "?t",
            "?literal",
            "?datatype",
            "?typeT",
            "?typeIri",
          ],
          values: [["?receipt"], [[iri(subject)]]],
          where: [
            ["optional", { "@id": "?receipt", "?predicate": "?object" }],
            // A fixed subject and a local time check ask the indexed scan for the assertion
            // time before the optional join. Keep missing times for the history check below.
            [
              "optional",
              { "@id": subject, "rdf:type": { "@value": "?type", "@t": "?typeT" } },
              ["filter", `(<= (coalesce (t ?type) 0) ${cut.head})`],
            ],
            [
              "optional",
              { "@id": "?receipt", "bus:mailboxRecord": { "@value": "?json", "@t": "?t" } },
            ],
            ["bind", "?literal", "(isLiteral ?json)"],
            ["bind", "?datatype", "(datatype ?json)"],
            ["bind", "?typeIri", "(isIRI ?type)"],
          ],
        })
        .pipe(Effect.flatMap(decode(ReceiptRows)));
      const first = rows[0];
      if (rows.length === 1 && first?.[0] === null)
        return { status: "ABSENT" } satisfies ReceiptNode;
      if (
        rows.length !== 2 ||
        first === undefined ||
        first[2] === null ||
        first[3] === null ||
        first[4] === null ||
        first[5] !== true ||
        !stringType(first[6]) ||
        first[8] !== true ||
        rows.some(
          (row) =>
            row[2] !== first[2] || row[3] !== first[3] || row[4] !== first[4] || row[7] !== first[7]
        )
      )
        return { status: "MALFORMED" } satisfies ReceiptNode;
      return yield* validateReceipt(operation, cut, first[2], first[7], first[3], first[4]);
    });

  /** The marker, single pointer and named receipt, at one immutable cut. */
  const headAt = (
    key: string,
    cut: Pin,
    withDispatch: boolean,
    proof?: "linked" | Extract<ReceiptNode, { status: "FOUND" }>
  ) =>
    Effect.gen(function* () {
      const absent: Head = {
        state: { status: "ABSENT" },
        markerT: null,
        pointerT: null,
        operation: null,
        dispatch: null,
      };
      if (cut.head === 0) return absent;
      // Keep the independent subject scans and assertion times in separate UNION
      // arms. Joining the optional guard can hide a replaced pointer at an older cut.
      const arm = (subject: string, filter: string) => [
        { "@id": subject, "?headField": { "@value": "?value", "@t": "?assertionT" } },
        ["filter", filter],
        ["filter", "(>= (coalesce (t ?value) 0) 0)"],
        ["bind", "?literal", "(isLiteral ?value)"],
        ["bind", "?datatype", "(datatype ?value)"],
      ];
      const mailbox = arm(
        key,
        `(or (= ?headField <${BUS}mailboxMarker>) (= ?headField <${BUS}mailboxHead>))`
      );
      const select = ["?headField", "?value", "?assertionT", "?literal", "?datatype"];
      const arms = [mailbox];
      if (withDispatch) arms.push(arm(dispatchIri(key), `(= ?headField <${BUS}dispatchGuard>)`));
      // A direct proof or writer checks the receipt independently and can reuse it.
      // A position read needs at most two head fields, one guard and two receipt fields.
      const evidence =
        proof === "linked"
          ? yield* transport
              .at(cut.head, {
                select: [
                  ...select,
                  "?ref",
                  "?receipt",
                  "?field",
                  "?obj",
                  "?t",
                  "?isLit",
                  "?dt",
                  "?isIri",
                ],
                where: [["union", ...arms, receiptArm(key)]],
                limit: 6,
              })
              .pipe(Effect.flatMap(decode(LinkedRows)))
          : yield* transport
              .at(cut.head, {
                select,
                where: withDispatch ? [["union", ...arms]] : mailbox,
                limit: 4,
              })
              .pipe(Effect.flatMap(decode(HeadRows)));
      if (evidence.length >= 6) return yield* invalid();
      const fields = evidence.filter((row) => row[0] !== null);
      const linked = evidence.filter((row) => row[0] === null);
      const isGuard = ([p]: readonly [string, ...unknown[]]) =>
        p === dispatchField || p === `${BUS}dispatchGuard`;
      if (!withDispatch && fields.some(isGuard)) return yield* invalid();
      const dispatch = yield* decodeDispatch(
        key,
        cut,
        fields.filter(isGuard).map(([, v, t]) => [v, t] as const)
      );
      const rows = fields.filter((row) => !isGuard(row));
      if (rows.length === 0) {
        if (linked.length || (yield* predicatesAt(key, cut)).length !== 0) return yield* invalid();
        return { ...absent, dispatch };
      }
      const initial = rows.find(([p]) => p === "bus:mailboxMarker" || p === `${BUS}mailboxMarker`);
      const pointer = rows.find(([p]) => p === "bus:mailboxHead" || p === `${BUS}mailboxHead`);
      if (
        rows.length !== 2 ||
        !initial ||
        !pointer ||
        initial[1] !== marker ||
        initial[2] < 1 ||
        pointer[2] < initial[2] ||
        pointer[2] > cut.head
      )
        return yield* invalid();
      const [, , markerT] = initial;
      const [, reference, pointerT] = pointer;
      const operation = reference.startsWith(receiptPrefix)
        ? reference.slice(receiptPrefix.length)
        : "";
      if (!validOperation(operation)) return yield* invalid();
      let receipt: ReceiptNode;
      if (proof === "linked") {
        const type = linked.find((row) => row[12]);
        const record = linked.find((row) => row[10]);
        if (
          linked.length !== 2 ||
          !type ||
          !record ||
          linked.some((row) => row[5] !== reference || row[6] !== reference)
        )
          return yield* invalid();
        receipt = yield* validateReceipt(operation, cut, type[8], type[9], record[8], record[9]);
      } else {
        receipt =
          proof?.record.operation === operation && proof.t === cut.head
            ? proof
            : yield* receiptNode(operation, cut);
      }
      if (
        receipt.status !== "FOUND" ||
        receipt.t !== pointerT ||
        receipt.record.mailbox !== key ||
        (receipt.record.previous === null) !== (markerT === pointerT)
      )
        return yield* invalid();
      const current = { record: receipt.record, t: receipt.t };
      const state: MailboxState =
        receipt.record.kind === "unresolved"
          ? { status: "UNRESOLVED", reason: receipt.record.reason, current }
          : {
              status: "FOUND",
              initialT: markerT,
              position:
                receipt.record.kind === "start" ? receipt.record.position : receipt.record.through,
              current,
            };
      return { state, markerT, pointerT, operation, dispatch } satisfies Head;
    });

  const mailboxAt = (address: string, cut: Pin, guarded = false) =>
    bounded(
      Effect.gen(function* () {
        yield* present(cut);
        const head = yield* headAt(mailboxIri(address), cut, guarded, "linked");
        yield* present(cut);
        if (!guarded) return head.state;
        if (head.dispatch?.status === "OPEN") {
          // The awakened owner can read immediately. Withhold dispatchRevision:
          // even a readable OPEN is never a predecessor for a second grant.
          if (isIssueAction(head.dispatch.key.action)) return head.state;
          return yield* new LedgerError({
            message: "A station action is still open for this address. Retry after it retires.",
          });
        }
        if (head.state.status === "FOUND")
          return { ...head.state, dispatchRevision: head.dispatch?.revision ?? null };
        return head.state;
      })
    ).pipe(Effect.withSpan("Ledger.mailboxAt"));

  // To report absence we must still validate the current mailbox. A writer can use
  // that head within this attempt, after the final check that the cut is present.
  const inspectReceipt = (address: string, operation: string, cut: Pin, forWrite = false) =>
    bounded(
      Effect.gen(function* () {
        if (!validOperation(operation))
          return { status: "UNAVAILABLE" } satisfies MailboxReceiptRead;
        yield* present(cut);
        const receipt =
          cut.head === 0 ? ({ status: "ABSENT" } as const) : yield* receiptNode(operation, cut);
        if (receipt.status === "MALFORMED")
          return { status: "MALFORMED", cut } satisfies MailboxReceiptRead;
        if (receipt.status === "ABSENT") {
          const head = yield* headAt(mailboxIri(address), cut, forWrite);
          if (cut.head !== 0) yield* present(cut);
          return { status: "ABSENT", cut, head } as const;
        }
        // Always verify the original reference. A later snapshot cannot stand in
        // for the receipt as it was stored at that earlier transaction.
        const original = yield* headAt(
          receipt.record.mailbox,
          { head: receipt.t, incarnation: cut.incarnation },
          false,
          receipt.t === cut.head ? receipt : undefined
        );
        if (original.operation !== operation || original.pointerT !== receipt.t) {
          return { status: "MALFORMED", cut } satisfies MailboxReceiptRead;
        }
        yield* present(cut);
        if (receipt.record.mailbox !== mailboxIri(address)) {
          return { status: "ADDRESS_MISMATCH", cut } satisfies MailboxReceiptRead;
        }
        return {
          status: "FOUND",
          record: receipt.record,
          t: receipt.t,
          cut,
        } satisfies MailboxReceiptRead;
      })
    ).pipe(
      Effect.catch(() => Effect.succeed({ status: "UNAVAILABLE" } satisfies MailboxReceiptRead))
    );

  const mailboxReceiptAt = (address: string, operation: string, cut: Pin) =>
    inspectReceipt(address, operation, cut).pipe(
      Effect.map(
        (read): MailboxReceiptRead => (read.status === "ABSENT" ? { status: "ABSENT", cut } : read)
      )
    );

  const absence = (subject: string, suffix: string) => [
    ["optional", { "@id": subject, [`?${suffix}Predicate`]: `?${suffix}Object` }],
    ["filter", `(not (bound ?${suffix}Object))`],
  ];
  const guard = (address: string, slot: string, prior: Head) => {
    const key = mailboxIri(address);
    const current =
      prior.operation === null
        ? [
            ["optional", { "@id": "?mailbox", "?mailboxPredicate": "?mailboxObject" }],
            ["filter", "(not (bound ?mailboxObject))"],
          ]
        : [
            ["values", ["?fence", [1]]],
            // Keep both assertion times in one independent scan. Indexed transaction joins
            // can otherwise lose the metadata binding of the second matched pattern.
            [
              "minus",
              { "@id": key, "?mailboxProperty": { "@value": "?observed", "@t": "?assertionT" } },
              [
                "filter",
                `(or (and (= ?observed ${JSON.stringify(marker)}) (or (not (bound ?assertionT)) (!= ?assertionT ${prior.markerT}))) (and (= ?observed ${JSON.stringify(mailboxReceiptIri(prior.operation))}) (or (not (bound ?assertionT)) (!= ?assertionT ${prior.pointerT}))))`,
              ],
              ["bind", "?fence", "1"],
            ],
            ["values", ["?expectedMarker", [literal(marker)]]],
            ["values", ["?expectedHead", [literal(mailboxReceiptIri(prior.operation))]]],
            {
              "@id": "?mailbox",
              "bus:mailboxMarker": "?marker",
              "bus:mailboxHead": "?head",
            },
            ["filter", "(and (sameTerm ?marker ?expectedMarker) (sameTerm ?head ?expectedHead))"],
            [
              "optional",
              { "@id": "?mailbox", "bus:mailboxMarker": "?otherMarker" },
              ["filter", "(not (sameTerm ?otherMarker ?expectedMarker))"],
            ],
            ["filter", "(not (bound ?otherMarker))"],
            [
              "optional",
              { "@id": "?mailbox", "bus:mailboxHead": "?otherHead" },
              ["filter", "(not (sameTerm ?otherHead ?expectedHead))"],
            ],
            ["filter", "(not (bound ?otherHead))"],
          ];
    return [["values", ["?mailbox", [iri(key)]]], ...current, ...vacantSuccessor(slot)];
  };
  const dispatchConditions = (address: string, basis: Pin, prior: string | null) =>
    Effect.gen(function* () {
      yield* present(basis);
      const head = yield* headAt(mailboxIri(address), basis, true);
      if (
        head.state.status !== "FOUND" ||
        head.dispatch?.status === "OPEN" ||
        (head.dispatch?.revision ?? null) !== prior
      )
        return undefined;
      const slot = yield* transport.ownership.prepare(address, basis);
      yield* present(basis);
      return guard(address, slot, head);
    });
  const update = (
    record: MailboxAck | MailboxStart,
    prior: Head,
    slot: string,
    extra: ReadonlyArray<unknown> = []
  ) => {
    const key = mailboxIri(record.address);
    const receipt = mailboxReceiptIri(record.operation);
    const fact = mailboxFactOf(record, prior.operation);
    return {
      where: [
        ...guard(record.address, slot, prior),
        ...dispatchWhere(record.address, prior.dispatch),
        ...absence(receipt, "receipt"),
        ...extra,
      ],
      ...(prior.operation === null
        ? {}
        : {
            delete: { "@id": key, "bus:mailboxHead": literal(mailboxReceiptIri(prior.operation)) },
          }),
      insert: [
        {
          "@id": key,
          ...(prior.operation === null ? { "bus:mailboxMarker": literal(marker) } : {}),
          "bus:mailboxHead": literal(receipt),
        },
        {
          "@id": receipt,
          "@type": `bus:Mailbox${recordType(fact.kind)}`,
          "bus:mailboxRecord": literal(encodeMailboxFact(fact)),
        },
      ],
    };
  };
  const checkInput = (record: MailboxAck | MailboxStart, basis: Pin) =>
    Effect.gen(function* () {
      const checked = yield* Schema.decodeUnknownEffect(MailboxRecordSchema, {
        onExcessProperty: "error",
      })(record).pipe(Effect.mapError(invalid));
      if (!validAddress(checked.address))
        return yield* new LedgerError({
          message:
            "Fluree cannot represent an address with an unpaired UTF-16 surrogate; nothing was written.",
        });
      if (
        !validOperation(checked.operation) ||
        basis.incarnation !== transport.instance ||
        checked.kind === "unresolved" ||
        checked.run === ""
      )
        return yield* invalid();
      return checked;
    });
  const latest = Effect.gen(function* () {
    const incarnation = yield* transport.incarnation;
    const head = yield* transport.head;
    return { head, incarnation } satisfies Pin;
  });
  const sameHead = (a: Head, b: Head) =>
    a.operation === b.operation && a.markerT === b.markerT && a.pointerT === b.pointerT;
  // An earlier snapshot cannot contain a pointer first asserted after it.
  // This proves refusal only. Equality still needs the original mailbox checks.
  const changedSince = (head: Head, basis: Pin) =>
    head.pointerT !== null && head.pointerT > basis.head;

  const inspectWrite = (record: MailboxAck | MailboxStart, basis: Pin) =>
    Effect.gen(function* () {
      const current = { head: yield* present(basis), incarnation: basis.incarnation };
      const existing = yield* inspectReceipt(record.address, record.operation, current, true);
      return { current, existing };
    });

  const appendMailboxAck = (input: MailboxAck, basis: Pin) =>
    Effect.gen(function* () {
      const record = yield* checkInput(input, basis);
      if (record.kind !== "ack") return yield* invalid();
      const { current, existing } = yield* inspectWrite(record, basis).pipe(
        Effect.withSpan("Ledger.ack.inspect")
      );
      if (existing.status === "FOUND")
        return mailboxIntentMatches(record, existing.record)
          ? ({
              status: "APPLIED",
              cut: { head: existing.t, incarnation: current.incarnation },
            } satisfies MailboxWrite)
          : ({ status: "IDENTITY_MISMATCH", cut: current } satisfies MailboxWrite);
      if (existing.status === "ADDRESS_MISMATCH")
        return { status: "IDENTITY_MISMATCH", cut: current } satisfies MailboxWrite;
      if (existing.status !== "ABSENT") return { status: "UNKNOWN" } satisfies MailboxWrite;
      if (changedSince(existing.head, basis))
        return { status: "CONFLICT", cut: current } satisfies MailboxWrite;
      const prior =
        current.head === basis.head
          ? existing.head
          : yield* headAt(mailboxIri(record.address), basis, false);
      // A fresh ACK of an earlier peek still uses that peek's position and presence.
      // Only the dispatch predecessor is captured at this new write attempt.
      const { dispatch } = existing.head;
      if (
        !sameHead(prior, existing.head) ||
        (dispatch?.status === "OPEN" &&
          (!isIssueAction(dispatch.key.action) ||
            dispatch.key.binding.run !== record.run ||
            dispatch.key.joinId !== record.subscription.presenceId))
      )
        return { status: "CONFLICT", cut: current } satisfies MailboxWrite;
      if (
        prior.state.status !== "FOUND" ||
        record.from !== prior.state.position ||
        record.dataCut.head > basis.head ||
        record.dataCut.incarnation !== basis.incarnation
      )
        return { status: "CONFLICT", cut: current } satisfies MailboxWrite;
      const fact = mailboxFactOf(record, prior.operation);
      if (!validMailboxFactAt(fact, basis.head + 1, basis.incarnation)) return yield* invalid();
      const slot = yield* transport.ownership.prepare(record.address, basis);
      if (
        current.head !== basis.head &&
        (yield* transport.ownership.prepare(record.address, current)) !== slot
      )
        return { status: "CONFLICT", cut: current } satisfies MailboxWrite;
      const response = yield* transport
        .update(update(record, existing.head, slot))
        .pipe(Effect.withSpan("Ledger.ack.update"), Effect.option);
      return yield* Effect.gen(function* () {
        const answered =
          Option.isSome(response) && response.value >= current.head && response.value > 0;
        const cut = answered
          ? { head: response.value, incarnation: basis.incarnation }
          : yield* latest;
        if (cut.incarnation !== basis.incarnation)
          return { status: "UNKNOWN" } satisfies MailboxWrite;
        const saved = yield* mailboxReceiptAt(record.address, record.operation, cut);
        if (saved.status === "FOUND")
          return mailboxIntentMatches(record, saved.record)
            ? ({
                status: "APPLIED",
                cut: { head: saved.t, incarnation: cut.incarnation },
              } satisfies MailboxWrite)
            : ({ status: "IDENTITY_MISMATCH", cut } satisfies MailboxWrite);
        if (saved.status === "ADDRESS_MISMATCH")
          return { status: "IDENTITY_MISMATCH", cut } satisfies MailboxWrite;
        if (saved.status === "ABSENT" && answered)
          return { status: "CONFLICT", cut } satisfies MailboxWrite;
        return { status: "UNKNOWN" } satisfies MailboxWrite;
      }).pipe(
        Effect.withSpan("Ledger.ack.settle"),
        Effect.catch(() => Effect.succeed({ status: "UNKNOWN" } satisfies MailboxWrite))
      );
    }).pipe(
      Effect.timeoutOrElse({
        duration: transport.timeout,
        orElse: () => Effect.succeed({ status: "UNKNOWN" } satisfies MailboxWrite),
      })
    );

  const admitWithStart = (message: Message, input: MailboxStart, basis: Pin) =>
    Effect.gen(function* () {
      if (
        input.origin === "import" ||
        input.origin === "reconcile" ||
        message.kind !== "presence" ||
        message.presence?.status !== "joined" ||
        message.from !== input.address ||
        message.id !== input.operation ||
        (message.presence.rejoinOf ?? message.id) !== input.run
      )
        return yield* invalid();
      yield* storable(message);
      const start = yield* checkInput(input, basis);
      if (start.kind !== "start") return yield* invalid();
      const messageJson = yield* Schema.encodeEffect(MessageJson)(message).pipe(
        Effect.mapError(invalid)
      );
      const { current, existing } = yield* inspectWrite(start, basis);
      if (existing.status === "ADDRESS_MISMATCH")
        return { status: "REFUSED", cut: current } satisfies Admission;
      if (existing.status === "MALFORMED" || existing.status === "UNAVAILABLE")
        return { status: "UNKNOWN" } satisfies Admission;
      if (existing.status === "FOUND" && !mailboxIntentMatches(start, existing.record))
        return { status: "REFUSED", cut: current } satisfies Admission;
      // A retry can follow later holdings. Its old presence is evidence of the original
      // operation, never of present authority. Use its own basis when proving the old slot.
      const expected =
        existing.status === "FOUND" && existing.t > basis.head
          ? { slot: yield* transport.ownership.prepare(message.from, basis), after: basis.head }
          : undefined;
      const attempted = yield* Effect.option(knownEntry(message, messageJson, current, expected));
      if (Option.isNone(attempted)) return { status: "UNKNOWN" } satisfies Admission;
      const attempt = attempted.value;
      if (existing.status === "FOUND") {
        if (attempt.status === "DIFFERENT" && attempt.t === existing.t)
          return { status: "REFUSED", cut: current } satisfies Admission;
        if (attempt.status !== "SAME" || attempt.t !== existing.t)
          return { status: "UNKNOWN" } satisfies Admission;
        return {
          status: "ADMITTED",
          cut: { head: existing.t, incarnation: current.incarnation },
        } satisfies Admission;
      }
      if (attempt.status === "MALFORMED") return { status: "UNKNOWN" } satisfies Admission;
      if (attempt.status !== "ABSENT")
        return { status: "REFUSED", cut: current } satisfies Admission;
      if (start.position > basis.head) return yield* invalid();
      if (changedSince(existing.head, basis))
        return { status: "REFUSED", cut: current } satisfies Admission;
      const prior =
        current.head === basis.head
          ? existing.head
          : yield* headAt(mailboxIri(start.address), basis, true);
      if (!admitsMailboxStart(prior.state, start, basis.head, message.presence))
        return { status: "REFUSED", cut: basis } satisfies Admission;
      if (prior.dispatch?.status === "OPEN" || !sameHead(prior, existing.head))
        return { status: "REFUSED", cut: current } satisfies Admission;
      const fact = mailboxFactOf(start, prior.operation);
      if (!validMailboxFactAt(fact, basis.head + 1, basis.incarnation)) return yield* invalid();
      yield* present(basis);
      const slot = yield* transport.ownership.prepare(message.from, basis);
      if (
        current.head !== basis.head &&
        (yield* transport.ownership.prepare(message.from, current)) !== slot
      )
        return { status: "REFUSED", cut: current } satisfies Admission;
      const transaction = update(
        start,
        prior,
        slot,
        absence(`urn:agent-bus:message:${message.id}`, "message")
      );
      const response = yield* Effect.option(
        transport.update({
          ...transaction,
          insert: [
            { ...toGuardedNode(message, messageJson), ...predecessor(slot) },
            successor(slot, message.id),
            ...transaction.insert,
          ],
        })
      );
      return yield* Effect.gen(function* () {
        const answered =
          Option.isSome(response) && response.value >= current.head && response.value > 0;
        const cut = answered
          ? { head: response.value, incarnation: basis.incarnation }
          : yield* latest;
        if (cut.incarnation !== basis.incarnation) return { status: "UNKNOWN" } satisfies Admission;
        const receipt = yield* mailboxReceiptAt(start.address, start.operation, cut);
        const stored = yield* knownEntry(message, messageJson, cut, { slot, after: basis.head });
        if ((yield* transport.incarnation) !== cut.incarnation)
          return { status: "UNKNOWN" } satisfies Admission;
        if (receipt.status === "ADDRESS_MISMATCH")
          return { status: "REFUSED", cut } satisfies Admission;
        if (receipt.status === "FOUND" && !mailboxIntentMatches(start, receipt.record))
          return { status: "REFUSED", cut } satisfies Admission;
        if (receipt.status === "FOUND" && stored.status === "DIFFERENT" && stored.t === receipt.t)
          return { status: "REFUSED", cut } satisfies Admission;
        if (receipt.status === "FOUND" && stored.status === "SAME" && stored.t === receipt.t)
          return {
            status: "ADMITTED",
            cut: { head: receipt.t, incarnation: cut.incarnation },
          } satisfies Admission;
        if (
          receipt.status === "ABSENT" &&
          (stored.status === "SAME" ||
            stored.status === "DIFFERENT" ||
            (stored.status === "ABSENT" && answered))
        )
          return { status: "REFUSED", cut } satisfies Admission;
        return { status: "UNKNOWN" } satisfies Admission;
      }).pipe(Effect.catch(() => Effect.succeed({ status: "UNKNOWN" } satisfies Admission)));
    }).pipe(
      Effect.timeoutOrElse({
        duration: transport.timeout,
        orElse: () => Effect.succeed({ status: "UNKNOWN" } satisfies Admission),
      })
    );

  return {
    mailboxAt,
    dispatchConditions,
    mailboxReceiptAt,
    knownEntry,
    admitWithStart,
    appendMailboxAck,
  };
};
