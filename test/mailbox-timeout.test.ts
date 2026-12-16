import { expect, test } from "bun:test";
import { Effect } from "effect";
import { LedgerError } from "../src/domain.ts";
import { type MailboxTransport, makeFlureeMailbox } from "../src/FlureeMailbox.ts";
import { encodeMailboxFact, mailboxFactOf, mailboxReceiptIri } from "../src/mailbox-model.ts";

const cut = { head: 1, incarnation: "fixture" };
const transport = (): MailboxTransport => ({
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
      Array.isArray(body.select) && body.select.includes("?marker")
        ? [[null, null, null, null, false, null, false, null]]
        : Array.isArray(body.select) && body.select.includes("?predicate")
          ? [[null, null, null, null, null, false, null, null, false]]
          : []
    ),
  history: () => Effect.succeed([]),
  update: () => Effect.succeed(cut.head),
  messageNode: () => ({}),
});

test("a stalled mailbox read fails at the total deadline, never as absence", async () => {
  const store = makeFlureeMailbox({ ...transport(), head: Effect.never });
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
  const historyCalls: Parameters<MailboxTransport["history"]>[] = [];
  const transportFixture = transport();
  const store = makeFlureeMailbox({
    ...transportFixture,
    timeout: "1 second",
    head: Effect.succeed(receiptCut.head),
    at: (head, body) => {
      if (head === receiptCut.head && Array.isArray(body.select)) {
        if (body.select.includes("?marker"))
          return Effect.succeed([
            ["v1", recordT, receipt, recordT, true, "xsd:string", true, "xsd:string"],
          ]);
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
    typeT === null || typeT === 0
      ? [
          [
            recordT,
            receiptCut.head,
            expect.objectContaining({
              values: [["?subject"], [[{ "@value": receipt, "@type": "@id" }]]],
              where: [
                {
                  "@id": "?subject",
                  "rdf:type": { "@value": "?type", "@t": "?t", "@op": "?asserted" },
                },
              ],
              limit: 2,
            }),
          ],
        ]
      : []
  );
  if (!valid && rows instanceof LedgerError) {
    expect(await Effect.runPromise(store.mailboxReceiptAt(address, operation, receiptCut))).toEqual(
      {
        status: "UNAVAILABLE",
      }
    );
  }
});
