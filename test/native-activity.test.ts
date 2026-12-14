import { expect, test } from "bun:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient } from "effect/http";
import type { Logged } from "../src/domain.ts";
import { layerFluree } from "../src/Fluree.ts";
import { commandIri, Ledger, messageIri, NativePresenceRead } from "../src/Ledger.ts";
import { mailboxIri, mailboxReceiptIri } from "../src/mailbox-model.ts";
import { datedPresences, orderedActivity, unchangedActivity } from "../src/native-activity.ts";

const id = (i: number) => `01a271d9-5c00-7000-8000-${i.toString().padStart(12, "0")}`;
const subject = messageIri(id(1));
const bus = "https://rawr.ai/ns/agent-bus#";
const xsd = "http://www.w3.org/2001/XMLSchema#";
const string = `${xsd}string`;
const type = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const fields = ["from", "id", "body", "json", "to", "subject", "host", "cwd", "repo", "branch"];
const flakes = [
  [subject, type, bus + "Message", "@id", true],
  [subject, bus + "ts", "2026-01-01T00:00:00Z", xsd + "dateTime", true],
  [subject, bus + "replyTo", messageIri(id(2)), "@id", true],
  ...fields.map((field) => [subject, bus + field, "value", string, true]),
];
const delta = (values: unknown[], retracts = 0) => ({
  "@context": {},
  parents: ["ba"],
  asserts: values.length - retracts,
  retracts,
  flakes: values,
});
const presence = [messageIri(id(2)), 5, 5, id(2), "already validated", "codex/a"];

test("an activity proof accepts only a fully described send away from prior presence subjects", () => {
  const sent = delta(flakes);
  const accepted = (raw: unknown) => unchangedActivity(raw, "ba", [presence]);
  expect(accepted(sent)).toBe(true);
  expect(accepted(delta([...flakes, [subject, bus + "to", "another", string, true]]))).toBe(true);
  expect(unchangedActivity(sent, "bb", [])).toBe(false);
  expect(unchangedActivity(sent, "ba", [[subject, 2, 2, id(1), "prior", "codex/b"]])).toBe(false);
  for (const bad of [
    null,
    {},
    { ...sent, parents: [] },
    { ...sent, parents: ["ba", "bb"] },
    { ...sent, "@context": { bus } },
    { ...sent, asserts: flakes.length + 1 },
    { ...sent, retracts: 1 },
    { ...sent, flakes: undefined },
    delta([]),
    delta(flakes.slice(1)),
    delta(flakes.map(([_, ...row]) => ["urn:other", ...row])),
    delta([[subject, type, bus + "Message", string, true], ...flakes.slice(1)]),
    delta([[subject, type, bus + "Message", "@id", true, "named"], ...flakes.slice(1)]),
    delta([...flakes, [messageIri(id(2)), bus + "to", "another", string, true]]),
    delta([...flakes, [subject, bus + "command", "inactivate", string, true]]),
    delta([...flakes, [subject, bus + "to", "old", string, false]], 1),
    delta([...flakes, [subject, type, bus + "Presence", "@id", true]]),
    delta([
      ...flakes,
      ["urn:agent-bus:command:" + id(5), type, bus + "AddressCommand", "@id", true],
    ]),
  ])
    expect(accepted(bad)).toBe(false);
});

test("the only activity exception with a retraction is an exact mailbox pointer replacement", () => {
  const key = mailboxIri("codex/a");
  const old = mailboxReceiptIri(id(1));
  const next = mailboxReceiptIri(id(2));
  const start = [key, bus + "mailboxHead", old, string, false];
  const end = [key, bus + "mailboxHead", next, string, true];
  const typed = [next, type, bus + "MailboxAck", "@id", true];
  const record = [next, bus + "mailboxRecord", "body", string, true];
  const accepts = (ops: unknown[]) => unchangedActivity(delta(ops, 1), "ba", [presence]);
  expect(accepts([end, record, typed, start])).toBe(true);
  expect(accepts([typed, start, end, record])).toBe(true);
  for (const ops of [
    [end, record, typed, end],
    [end, record, typed, start, ...flakes],
    [end, record, typed, [key, bus + "mailboxHead", next, string, false]],
    [end, record, typed, [mailboxIri("codex/b"), bus + "mailboxHead", old, string, false]],
    [end, record, [next, type, bus + "MailboxStart", "@id", true], start],
    [end, record, [next, type, bus + "MailboxAck", string, true], start],
    [end, [old, bus + "mailboxRecord", "body", string, true], typed, start],
    [end, [next, bus + "mailboxMarker", "body", string, true], typed, start],
    [end, record, typed, [...start, "graph"]],
    [end, record, typed, record],
  ])
    expect(accepts(ops)).toBe(false);
});

test("a fallback assertion date or ambiguous command order cannot seed a cross-commit proof", () => {
  expect(datedPresences([presence], 5)).toBe(true);
  for (const bad of [null, 0, -1, 6, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    for (const i of [1, 2]) {
      const row: unknown[] = presence.slice();
      row[i] = bad;
      expect(datedPresences([row], 5)).toBe(false);
    }
  }
  const entry = (t: number, address = "codex/a"): Logged => ({
    t,
    kind: "command",
    operation: id(3),
    command: { address, runtime: "codex", session: "test", run: "test" },
  });
  expect(orderedActivity([entry(5), entry(5, "codex/b")], 5)).toBe(true);
  expect(orderedActivity([entry(5), entry(5)], 5)).toBe(false);
  expect(orderedActivity([entry(0)], 5)).toBe(false);
  expect(orderedActivity([entry(6)], 5)).toBe(false);
});

for (const delayed of ["presence", "commands"]) {
  test(`a late ${delayed} response cannot displace a newer native activity pair`, async () => {
    const waiting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const requests: string[] = [];
    let head = 8;
    const commit = (t: number) => (t === 1 ? "ba" : t === 8 ? "bb" : t === 9 ? "bc" : "bd");
    const transport = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const path = decodeURIComponent(url.pathname);
      if (path.includes("/info/"))
        return Response.json({ ledger: { t: head }, t: head, commitId: commit(head) });
      if (path.includes("/show/")) {
        const t = Number(url.searchParams.get("commit")?.slice(2));
        if (t !== 1) requests.push("show:" + t);
        // A valid identity with no inspectable delta requires the ordinary read.
        return Response.json({ id: commit(t), t });
      }
      if (!path.includes("/query")) throw new Error("Unexpected fixture route.");
      const text =
        typeof init?.body === "string"
          ? init.body
          : ArrayBuffer.isView(init?.body)
            ? new TextDecoder().decode(init.body)
            : "";
      const { select, from } = JSON.parse(text) as { select: string[]; from?: string };
      const t =
        path.endsWith("@commit:bb") || path.endsWith("@t:8") || from?.endsWith("@t:8") ? 8 : head;
      const which = select.includes("?jt") ? "presence" : "commands";
      requests.push(which + ":" + t);
      if (which === delayed && t === 8) {
        waiting.resolve();
        await release.promise;
      }
      if (which === "presence") return Response.json([]);
      const command = {
        address: "codex/a",
        session: "a",
        run: "a",
        runtime: "codex",
        activity: t === 8 ? "inactive" : "active",
      };
      return Response.json([[commandIri(id(t)), JSON.stringify(command), t]]);
    };
    const provider = layerFluree(
      { url: "http://127.0.0.1:1", ledger: "fixture:main" },
      { existingOnly: true, reuseUnchangedNativeActivity: true }
    );
    const platform = FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(
          FetchHttpClient.Fetch,
          Object.assign(transport, { preconnect: fetch.preconnect })
        )
      )
    );
    const runtime = ManagedRuntime.make(provider.pipe(Layer.provide(platform)));
    const read = () =>
      runtime.runPromise(
        Effect.gen(function* () {
          const ledger = yield* Ledger;
          const { cut } = yield* ledger.presenceAt();
          const entries = yield* ledger.log(cut.head, cut);
          return entries.map((e) => (e.kind === "command" ? e.command.activity : undefined));
        }).pipe(Effect.provideService(NativePresenceRead, true))
      );
    const prior = read();
    try {
      await Promise.race([
        waiting.promise,
        prior.then(() => {
          throw new Error("The old read missed the gate.");
        }),
      ]);
      head = 9;
      expect(await read()).toEqual(["active"]);
      release.resolve();
      expect(await prior).toEqual(["inactive"]);
      requests.length = 0;
      expect(await read()).toEqual(["active"]);
      expect(requests).toEqual(["show:9"]);
      head = 10;
      requests.length = 0;
      expect(await read()).toEqual(["active"]);
      // A declined delta needs a fresh snapshot and its independent confirmation.
      expect(requests).toEqual(["show:10", "presence:10", "show:10", "commands:10"]);
    } finally {
      release.resolve();
      await Promise.allSettled([prior]);
      await runtime.dispose();
    }
  });
}
