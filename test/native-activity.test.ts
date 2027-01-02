import { expect, test } from "bun:test";
import { Message, Origin, Presence } from "@agent-bus/protocol/messages";
import { Ledger, type Logged } from "@agent-bus/store/contract";
import { Effect, Exit, Layer, ManagedRuntime, Option, Scheduler } from "effect";
import { FetchHttpClient } from "effect/http";
import { makeActivityStore } from "../services/bus/src/service/db/stores/activity.ts";
import { commandIri, messageIri } from "../services/bus/src/service/model/policy/entry-identity.ts";
import {
  mailboxIri,
  mailboxReceiptIri,
} from "../services/bus/src/service/model/policy/mailbox-record.ts";
import {
  datedPresences,
  NativePresenceRead,
  orderedActivity,
  unchangedActivity,
} from "../services/bus/src/service/model/policy/native-activity.ts";
import { layerFluree } from "./fluree-fixture.ts";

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

// Bound the barrier waits so a broken permit still reaches cleanup.
const within = async <A>(promise: Promise<A>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Presence read missed its barrier.")), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const nativePresenceRows = (head: number) => {
  const body = JSON.stringify({
    id: id(head),
    ts: "2026-01-01T00:00:00Z",
    from: "codex/a",
    to: ["*"],
    kind: "presence",
    body: "joined",
    presence: {
      runtime: "codex",
      status: "joined",
      topics: [],
      session: "session-" + head,
      installation: "test-installation",
    },
  });
  return [[messageIri(id(head)), head, head, id(head), body, "codex/a"]];
};
const expectedCut = (head: number) => ({ head, ids: [id(head)] });

for (const extra of [0, 1]) {
  test(`only repeated native presence within the decoded limit is shared (+${extra} bytes)`, async () => {
    const held = {
      id: id(2),
      from: "codex/a",
      ts: "2026-01-01T00:00:00Z",
      kind: "presence",
      body: "joined",
      to: ["*"],
      pierce: ["codex/b"],
      issueRef: { namespace: "linear/project", id: "issue" },
      origin: { host: "host" },
      presence: {
        session: "a",
        runtime: "codex",
        status: "joined",
        topics: ["team"],
        associations: [{ directory: "project", concerns: ["docs"] }],
      },
    } satisfies Message;
    const rows = [[messageIri(held.id), 5, 5, held.id, JSON.stringify(held), held.from]];
    const bytes = new TextEncoder().encode(JSON.stringify(rows).padEnd(2 * 1024 * 1024 + extra));
    let head = 8;
    const requests: string[] = [];
    const commit = () =>
      Effect.sync(() => {
        requests.push("show:" + head);
        return { id: head === 8 ? "ba" : "bb", raw: delta(flakes) };
      });
    const store = makeActivityStore(
      {
        retainedBytes: 32 * 1024 * 1024,
        reuseUnchanged: true,
        bounded: (read) => read,
        tip: Effect.sync(() => ({ head, nativeCommit: head === 8 ? "ba" : "bb" })),
        showCommit: commit,
        checkedCommitAt: commit,
        decodeJsonBody: (body) =>
          Effect.sync(() => {
            if (body instanceof ArrayBuffer) requests.push("decode");
            return JSON.parse(new TextDecoder().decode(body)) as unknown;
          }),
        nativePresence: () =>
          Effect.sync(() => {
            requests.push("presence");
            return Option.some({ response: rows, bytes: bytes.buffer });
          }),
        nativeCommands: (_commit, _head, _body, observe) =>
          Effect.sync(() => {
            requests.push("commands");
            observe(new TextEncoder().encode("[]"));
            return [];
          }),
        presence: () => Effect.die("unexpected presence"),
        log: () => Effect.die("unexpected log"),
        direct: () => Effect.die("unexpected direct"),
      },
      { instance: "one", incarnation: Effect.succeed("one") }
    );
    const read = () =>
      Effect.runPromise(store.presenceAt().pipe(Effect.provideService(NativePresenceRead, true)));
    const cold = await read();
    expect(Reflect.set(cold.entries[0]!, "from", "other")).toBe(false);
    await Effect.runPromise(store.log(head, cold.cut));
    const warm = await read();
    const original = warm.entries[0]!;
    const log = await Effect.runPromise(store.log(head, warm.cut));
    const item = log[0];
    if (item?.kind !== "presence") throw new Error("missing presence");
    expect(original).toBeInstanceOf(Message);
    expect(original.origin).toBeInstanceOf(Origin);
    expect(original.presence).toBeInstanceOf(Presence);
    expect(original).not.toBe(cold.entries[0]);
    if (!extra) {
      for (const value of [
        original,
        original.origin,
        original.issueRef,
        original.to,
        original.pierce,
        original.presence,
        original.presence?.topics,
        original.presence?.associations,
        original.presence?.associations?.[0],
        original.presence?.associations?.[0]?.concerns,
      ])
        expect(Object.isFrozen(value)).toBe(true);
      expect(Reflect.set(item.message.presence!.topics, "0", "other")).toBe(false);
    }
    Reflect.set(warm.entries, "0", undefined);
    Reflect.set(item, "t", 0);
    const next = await read();
    expect(next.cut).not.toBe(warm.cut);
    expect(next.entries).not.toBe(warm.entries);
    expect(next.entries[0] === original).toBe(extra === 0);
    expect(next.entries[0]).toEqual(held);
    expect(await Effect.runPromise(store.log(head, next.cut))).toEqual([
      { kind: "presence", t: 5, message: held },
    ]);
    expect(requests).toEqual([
      "presence",
      "show:8",
      "commands",
      "show:8",
      "decode",
      "show:8",
      ...(extra ? ["decode"] : []),
    ]);
    head++;
    const successor = await read();
    expect(successor.entries[0]).not.toBe(original);
    expect(successor.entries).toEqual([held]);
    expect(requests.slice(-2)).toEqual(["show:9", "decode"]);
  });
}

test("warm presence resolves the tip independently inside its own incarnation checks", async () => {
  const trace: string[] = [];
  let nextTarget: (() => Response) | undefined;
  let replaceOnClose = false;
  const transport = async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = decodeURIComponent(url.pathname);
    if (path.includes("/info/")) {
      trace.push("info");
      return Response.json({ ledger: { t: 8 }, t: 8, commitId: "bb" });
    }
    if (path.includes("/show/")) {
      const t = Number(url.searchParams.get("commit")?.slice(2));
      const closing = trace.at(-1) === "show:8";
      trace.push("show:" + t);
      if (t === 1) return Response.json({ t, id: replaceOnClose && closing ? "bc" : "ba" });
      const fault = nextTarget;
      nextTarget = undefined;
      return fault ? fault() : Response.json({ t, id: "bb" });
    }
    if (!path.endsWith("/fixture:main@commit:bb")) throw new Error("Unexpected read.");
    trace.push("presence");
    return Response.json(nativePresenceRows(8));
  };
  const platform = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        Object.assign(transport, { preconnect: fetch.preconnect })
      )
    )
  );
  const runtime = ManagedRuntime.make(
    layerFluree({ url: "http://127.0.0.1:1", ledger: "fixture:main" }, { existingOnly: true }).pipe(
      Layer.provide(platform)
    )
  );
  const read = async () => {
    trace.length = 0;
    const result = await runtime.runPromise(
      Effect.flatMap(Ledger, (ledger) => ledger.presenceAt()).pipe(
        Effect.provideService(NativePresenceRead, true)
      )
    );
    expect(result.entries.map((entry) => entry.id)).toEqual([id(8)]);
    return trace.slice();
  };
  try {
    await runtime.runPromise(Effect.asVoid(Ledger));
    const checks = ["show:1", "info"];
    const cold = ["presence", "show:1", "show:1", "show:8", "show:1"];
    const warm = [...checks, "show:8", "show:1"];
    expect(await read()).toEqual([...checks, ...cold]);
    expect(await read()).toEqual(warm);
    for (const fail of [
      () => Response.json({ id: "bc", t: 8 }),
      () => Response.json({ id: "bb", t: 7 }),
      () => Response.json({ t: 8 }),
      () => new Response("["),
      () => new Response(null, { status: 503 }),
      () => {
        throw new Error("Lost confirmation");
      },
    ]) {
      nextTarget = fail;
      // Every inconclusive comparison discards the old bytes before fetching again.
      expect(await read()).toEqual([...checks, "show:8", ...cold]);
      expect(await read()).toEqual(warm);
    }
    replaceOnClose = true;
    await expect(read()).rejects.toThrow("ledger was replaced");
    expect(trace).toEqual(warm);
    replaceOnClose = false;
    expect(await read()).toEqual(warm);
  } finally {
    await runtime.dispose();
  }
});

for (const scenario of [
  "cold",
  "interrupted",
  "cancel follower",
  "malformed",
  "warm",
  "superseded",
] as const) {
  test("independent native confirmations during a burst (" + scenario + ")", async () => {
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    let requests = 0;
    let confirmations = 0;
    let tips = 0;
    let enabled = false;
    let head = 8;
    let later = 0;
    const retry = Promise.withResolvers<void>();
    const both = Promise.withResolvers<void>();
    const warm = scenario === "warm";
    const transport = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const path = decodeURIComponent(url.pathname);
      if (path.includes("/info/")) {
        // Closing a tip request resumes that caller in the same turn.
        if (enabled)
          init?.signal?.addEventListener(
            "abort",
            () => {
              if (++tips === 3) queued.resolve();
            },
            { once: true }
          );
        return Response.json({ ledger: { t: head }, t: head, commitId: head === 8 ? "bb" : "bc" });
      }
      if (path.includes("/show/")) {
        const t = Number(url.searchParams.get("commit")?.slice(2));
        if (t === 8 && ++confirmations === 2 && warm) {
          blocked.resolve();
          await release.promise;
        }
        return Response.json({ id: t === 1 ? "ba" : t === 8 ? "bb" : "bc", t });
      }
      if (path.endsWith("/fixture:main@commit:bc")) {
        later++;
        return Response.json(nativePresenceRows(9));
      }
      if (!path.endsWith("/fixture:main@commit:bb")) throw new Error("Unexpected presence read.");
      if (++requests === 1 && !warm) {
        init?.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
        blocked.resolve();
        await release.promise;
        if (scenario === "malformed") return Response.json([["bad row"]]);
      }
      if (scenario === "superseded" && requests > 1) {
        if (requests === 3) both.resolve();
        await retry.promise;
      }
      return Response.json(nativePresenceRows(8));
    };
    const platform = FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(
          FetchHttpClient.Fetch,
          Object.assign(transport, { preconnect: fetch.preconnect })
        )
      )
    );
    const provider = layerFluree(
      { url: "http://127.0.0.1:1", ledger: "fixture:main" },
      { existingOnly: true, unfilteredHistory: true }
    );
    const runtime = ManagedRuntime.make(provider.pipe(Layer.provide(platform)));
    const read = Effect.flatMap(Ledger, (ledger) => ledger.presenceAt()).pipe(
      Effect.map(({ cut, entries }) => ({ head: cut.head, ids: entries.map((entry) => entry.id) })),
      Effect.provideService(NativePresenceRead, true),
      Effect.provideService(Scheduler.PreventSchedulerYield, true)
    );
    const controls = [new AbortController(), new AbortController(), new AbortController()] as const;
    const start = (control: AbortController) =>
      runtime.runPromiseExit(read, { signal: control.signal });
    const waiting: Array<ReturnType<typeof start>> = [];
    try {
      await runtime.runPromise(Effect.asVoid(Ledger));
      if (warm) expect(await runtime.runPromise(read)).toEqual(expectedCut(8));
      enabled = true;
      const owner = start(controls[0]);
      waiting.push(owner);
      await within(blocked.promise);
      const first = start(controls[1]);
      const second = start(controls[2]);
      waiting.push(first, second);
      await within(queued.promise);
      expect(requests).toBe(1);
      if (scenario === "superseded") {
        head = 9;
        expect(await within(runtime.runPromise(read))).toEqual(expectedCut(9));
        release.resolve();
        // Readers at the old commit can retry together and must leave the newer response intact.
        await within(both.promise);
        retry.resolve();
        for (const result of await within(Promise.all(waiting)))
          expect(Exit.isSuccess(result) && result.value).toEqual(expectedCut(8));
        expect(await runtime.runPromise(read)).toEqual(expectedCut(9));
        expect([requests, confirmations, later]).toEqual([3, 3, 1]);
      } else if (scenario === "malformed" || scenario === "cancel follower") {
        if (scenario === "cancel follower") {
          controls[1].abort();
          expect(Exit.hasInterrupts(await within(first))).toBe(true);
        }
        release.resolve();
        const [leader, follower, remaining] = await within(Promise.all([owner, first, second]));
        if (scenario === "malformed") {
          expect(Exit.isFailure(leader)).toBe(true);
          expect(Exit.isSuccess(follower) && follower.value).toEqual(expectedCut(8));
          expect(requests).toBeGreaterThanOrEqual(2);
        } else {
          expect(Exit.isSuccess(leader) && leader.value).toEqual(expectedCut(8));
          expect(requests).toBe(1);
        }
        expect(Exit.isSuccess(remaining) && remaining.value).toEqual(expectedCut(8));
        const before = requests;
        expect(await runtime.runPromise(read)).toEqual(expectedCut(8));
        expect([requests, confirmations]).toEqual([before, 3]);
      } else if (scenario === "interrupted") {
        controls[1].abort();
        expect(Exit.hasInterrupts(await within(first))).toBe(true);
        controls[0].abort();
        expect(Exit.hasInterrupts(await within(owner))).toBe(true);
        await within(cancelled.promise);
        const survivor = await within(second);
        expect(Exit.isSuccess(survivor) && survivor.value).toEqual(expectedCut(8));
        expect(await runtime.runPromise(read)).toEqual(expectedCut(8));
        expect([requests, confirmations]).toEqual([2, 2]);
      } else {
        if (warm) await within(Promise.all([first, second]));
        release.resolve();
        for (const result of await within(Promise.all(waiting)))
          expect(Exit.isSuccess(result) && result.value).toEqual(expectedCut(8));
        expect([requests, confirmations]).toEqual([1, warm ? 4 : 3]);
      }
    } finally {
      retry.resolve();
      release.resolve();
      for (const control of controls) control.abort();
      await Promise.allSettled(waiting);
      await runtime.dispose();
    }
  }, 7_000);
}

test("interrupted commands retry at the original pin and a copied pin reads both relations", async () => {
  const blocked = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  const transport = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = decodeURIComponent(url.pathname);
    if (path.includes("/info/")) return Response.json({ ledger: { t: 8 }, t: 8, commitId: "bb" });
    if (path.includes("/show/")) {
      const t = Number(url.searchParams.get("commit")?.slice(2));
      return Response.json({ id: t === 1 ? "ba" : "bb", t });
    }
    const text =
      typeof init?.body === "string"
        ? init.body
        : ArrayBuffer.isView(init?.body)
          ? new TextDecoder().decode(init.body)
          : "";
    const presence = (JSON.parse(text) as { select: string[] }).select.includes("?jt");
    requests.push(path.split("@").at(-1) + (presence ? "/presence" : "/commands"));
    if (presence) return Response.json(nativePresenceRows(8));
    if (requests.length === 2) {
      init?.signal?.addEventListener("abort", () => cancelled.resolve(), { once: true });
      blocked.resolve();
      await release.promise;
    }
    return Response.json([]);
  };
  const platform = FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.succeed(
        FetchHttpClient.Fetch,
        Object.assign(transport, { preconnect: fetch.preconnect })
      )
    )
  );
  const provider = layerFluree(
    { url: "http://127.0.0.1:1", ledger: "fixture:main" },
    { existingOnly: true }
  );
  const runtime = ManagedRuntime.make(provider.pipe(Layer.provide(platform)));
  const controller = new AbortController();
  try {
    const ledger = await runtime.runPromise(Ledger);
    const { cut } = await runtime.runPromise(
      ledger.presenceAt().pipe(Effect.provideService(NativePresenceRead, true))
    );
    expect(ledger.nativeCommitFor?.(cut)).toBe("bb");
    const log = ledger.log(8, cut);
    const pending = runtime.runPromiseExit(log, { signal: controller.signal });
    await within(blocked.promise);
    controller.abort();
    expect(Exit.hasInterrupts(await within(pending))).toBe(true);
    await within(cancelled.promise);
    release.resolve();
    const expected = await runtime.runPromise(log);
    expect(expected).toHaveLength(1);
    expect(await runtime.runPromise(log)).toEqual(expected);
    expect(requests).toEqual(["commit:bb/presence", "commit:bb/commands", "commit:bb/commands"]);
    requests.length = 0;
    const copy = { ...cut };
    expect(ledger.nativeCommitFor?.(copy)).toBeUndefined();
    expect(await runtime.runPromise(ledger.log(8, copy))).toEqual(expected);
    expect(await runtime.runPromise(log)).toEqual(expected);
    expect(requests).toEqual(["t:8/presence", "t:8/commands"]);
  } finally {
    controller.abort();
    release.resolve();
    await runtime.dispose();
  }
});
