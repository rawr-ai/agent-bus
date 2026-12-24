import { expect, test } from "bun:test";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Message } from "@agent-bus/protocol/messages";
import { Effect } from "effect";
import {
  makeMailboxReceipts,
  type ReceiptSource,
} from "../services/bus/src/service/db/stores/mailbox-receipts.ts";
import { messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import {
  encodeMailboxFact,
  mailboxFactOf,
  mailboxReceiptIri,
} from "../services/bus/src/service/model/policy/mailbox-record.ts";

const cut = { head: 1, incarnation: "fixture" };
const transport = (): ReceiptSource => ({
  ownership: {
    eraAt: () => Effect.succeed(1),
    prepare: () => Effect.succeed("urn:slot"),
    proves: () => Effect.succeed(true),
  },
  instance: cut.incarnation,
  timeout: "20 millis",
  head: Effect.succeed(cut.head),
  incarnation: Effect.succeed(cut.incarnation),
  at: (_head, body) =>
    Effect.succeed(
      Array.isArray(body.select) && body.select.includes("?predicate")
        ? [[null, null, null, null, null, false, null, null, false]]
        : []
    ),
  history: () => Effect.succeed([]),
  update: () => Effect.succeed(cut.head),
});

test("a stalled mailbox read fails at the total deadline, never as absence", async () => {
  const store = makeMailboxReceipts({ ...transport(), head: Effect.never });
  await expect(Effect.runPromise(store.mailboxAt("claude/timeouts", cut))).rejects.toThrow(
    "timed out"
  );
  expect(
    (await Effect.runPromise(store.mailboxReceiptAt("claude/timeouts", Bun.randomUUIDv7(), cut)))
      .status
  ).toBe("UNAVAILABLE");
});

const address = "claude/receipt";
const operation = "00000000-0000-7000-8000-000000000001";
const receipt = mailboxReceiptIri(operation);
const receiptType = "bus:MailboxStart";
const recordT = 4;
const receiptCut = { ...cut, head: 7 };
const record = mailboxFactOf(
  { version: 1, kind: "start", operation, address, run: "run", origin: "join", position: 2 },
  null
);
const recordJson = encodeMailboxFact(record);
const original = [receiptType, recordT, true];
const historyFailure = new LedgerError({ message: "Receipt type history unavailable." });
const typeHistoryCall = (
  subject: string,
  kind: Parameters<ReceiptSource["history"]>[3]
): Parameters<ReceiptSource["history"]> => [
  recordT,
  receiptCut.head,
  expect.objectContaining({
    values: [["?subject"], [[{ "@value": subject, "@type": "@id" }]]],
    where: [
      {
        "@id": "?subject",
        "rdf:type": { "@value": "?type", "@t": "?t", "@op": "?asserted" },
      },
    ],
    limit: 2,
  }),
  kind,
];

const markerRow = ["bus:mailboxMarker", "v1", recordT, true, "xsd:string"];
const pointerRow = ["bus:mailboxHead", receipt, recordT, true, "xsd:string"];

test.each([
  { name: "missing pointer", rows: [markerRow] },
  { name: "two pointers", rows: [pointerRow, pointerRow] },
  { name: "two markers", rows: [markerRow, markerRow, pointerRow] },
  {
    name: "future reference",
    rows: [markerRow, ["bus:mailboxHead", receipt, 8, true, "xsd:string"]],
  },
  {
    name: "zero marker time",
    rows: [["bus:mailboxMarker", "v1", 0, true, "xsd:string"], pointerRow],
  },
  { name: "IRI pointer", rows: [markerRow, ["bus:mailboxHead", receipt, recordT, false, "@id"]] },
])("a $name cannot establish a mailbox, even with a plausible receipt", async ({ rows }) => {
  let requests = 0;
  const store = makeMailboxReceipts({
    ...transport(),
    head: Effect.succeed(receiptCut.head + 1),
    at: (t, body) => {
      requests++;
      expect(t).toBe(receiptCut.head);
      expect(body.where).toBeArray();
      if (Array.isArray(body.where)) expect(body.where[0]).toMatchObject({ "@id": record.mailbox });
      return Effect.succeed(rows);
    },
  });
  await expect(Effect.runPromise(store.mailboxAt(address, receiptCut))).rejects.toThrow(
    "Invalid or incomplete mailbox data"
  );
  expect(requests).toBe(1);
});

test.each([
  { name: "missing type time", typeT: null, rows: [original], valid: true },
  { name: "zero type time", typeT: 0, rows: [original], valid: true },
  { name: "empty history", typeT: 0, rows: [], valid: false },
  {
    name: "extra type history",
    typeT: 0,
    rows: [original, [receiptType, receiptCut.head, false]],
    valid: false,
  },
  {
    name: "different historical type",
    typeT: 0,
    rows: [["bus:MailboxAck", recordT, true]],
    valid: false,
  },
  { name: "later assertion", typeT: 0, rows: [[receiptType, recordT + 1, true]], valid: false },
  { name: "sole retraction", typeT: 0, rows: [[receiptType, recordT, false]], valid: false },
  { name: "history failure", typeT: 0, rows: historyFailure, valid: false },
  { name: "positive matching type time", typeT: recordT, rows: historyFailure, valid: true },
  { name: "positive mismatching type time", typeT: recordT + 1, rows: [original], valid: false },
])("checks the current receipt with $name", async ({ typeT, rows, valid }) => {
  const historyCalls: Parameters<ReceiptSource["history"]>[] = [];
  const transportFixture = transport();
  const store = makeMailboxReceipts({
    ...transportFixture,
    timeout: "1 second",
    head: Effect.succeed(receiptCut.head),
    at: (head, body) => {
      if (head === receiptCut.head && Array.isArray(body.select)) {
        if (body.select.includes("?headField")) return Effect.succeed([pointerRow, markerRow]);
        if (body.select.includes("?typeT")) {
          const projected = [receiptType, recordJson, recordT, true, "xsd:string", typeT, true];
          return Effect.succeed([
            ["rdf:type", receiptType, ...projected],
            ["bus:mailboxRecord", recordJson, ...projected],
          ]);
        }
      }
      return transportFixture.at(head, body);
    },
    history: (...args) => {
      historyCalls.push(args);
      return rows instanceof LedgerError ? Effect.fail(rows) : Effect.succeed(rows);
    },
  });

  const read = Effect.runPromise(store.mailboxAt(address, receiptCut));
  if (valid) {
    expect(await read).toEqual({
      status: "FOUND",
      initialT: recordT,
      position: 2,
      current: { record, t: recordT },
    });
  } else {
    await expect(read).rejects.toThrow(
      rows instanceof LedgerError ? rows.message : "Invalid or incomplete mailbox data."
    );
  }
  expect(historyCalls).toEqual(
    typeT === null || typeT === 0 ? [typeHistoryCall(receipt, "receipt_type")] : []
  );
  if (!valid && rows instanceof LedgerError) {
    expect(await Effect.runPromise(store.mailboxReceiptAt(address, operation, receiptCut))).toEqual(
      {
        status: "UNAVAILABLE",
      }
    );
  }
});

test.each([
  { typeT: null, valid: true },
  { typeT: 0, valid: true },
  { typeT: recordT, valid: true },
  { typeT: recordT + 1, valid: false },
])("checks a known message with type time $typeT", async ({ typeT, valid }) => {
  const message = new Message({
    id: operation,
    ts: "2026-12-13T00:00:00Z",
    from: address,
    to: ["claude/inbox"],
    kind: "message",
    body: "known message",
  });
  const messageType = "bus:Message";
  const stringDatatype = "xsd:string";
  const historyCalls: Parameters<ReceiptSource["history"]>[] = [];
  const store = makeMailboxReceipts({
    ...transport(),
    timeout: "1 second",
    head: Effect.succeed(receiptCut.head),
    at: () =>
      Effect.succeed([
        [
          message.id,
          messageType,
          message.from,
          recordT,
          true,
          stringDatatype,
          true,
          typeT,
          recordT,
          recordT,
          true,
          stringDatatype,
          true,
          stringDatatype,
          true,
        ],
      ]),
    history: (...args) => {
      historyCalls.push(args);
      return Effect.succeed([[messageType, recordT, true]]);
    },
  });

  expect(
    await Effect.runPromise(store.knownEntry(message, JSON.stringify(message), receiptCut))
  ).toEqual(valid ? { status: "SAME", t: recordT } : { status: "MALFORMED" });
  expect(historyCalls).toEqual(
    typeT === null || typeT === 0 ? [typeHistoryCall(messageIri(message.id), "message_type")] : []
  );
});
