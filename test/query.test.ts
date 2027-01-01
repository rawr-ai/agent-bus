// The read-only query tools (bus_query, bus_run_query, bus_queries) and the presets built on
// them, driven through the real McpServer on the shared throwaway Fluree server.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LedgerError } from "@agent-bus/protocol/errors";
import { Message, MessageJson, Origin, Presence } from "@agent-bus/protocol/messages";
import { operationNames } from "@agent-bus/protocol/query";
import { Ledger, QueryGateway } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import { Clock, Context, Duration, Effect, Layer, ManagedRuntime, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import type { ServeBinding } from "../resources/installation/contract.ts";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import { CATALOGUE_VERSION } from "../services/bus/src/service/model/policy/catalogue.ts";
import { atCommit } from "../services/bus/src/service/model/policy/query-page.ts";
import { READABLE_PREDICATES, runSparql } from "../services/bus/src/service/model/policy/sparql.ts";
import { BusFixture, layerBus } from "./bus-fixture.ts";
import { boundary, chunked, padded, stallBeforeHeaders, stallMidBody } from "./fluree-boundary.ts";
import { startFileFlureeServer } from "./fluree-file-server.ts";
import { layerFluree } from "./fluree-fixture.ts";
import { flureeBin, flureeFetch, freshLedger, insertRaw } from "./fluree-server.ts";
import { verifyServeHistory } from "./installation-fixture.ts";
import { layerJsonl } from "./jsonl-ledger.ts";
import { mailboxPosition } from "./mailbox-position.ts";
import { ledgerReads } from "./query-observations.ts";
import * as Serve from "./serve.ts";

type Config = Awaited<ReturnType<typeof freshLedger>>;
type Json = Record<string, any>;

const indexCut = async (config: Config) => {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fetch(
      `${config.url}/v1/fluree/info/${encodeURIComponent(config.ledger)}`,
      { headers: { authorization: `Bearer ${config.token}` } }
    );
    if (!response.ok) throw new Error(`Fixture info failed (HTTP ${response.status})`);
    const { ledger } = (await response.json()) as {
      ledger: { t: number; "index-t": number };
    };
    if (ledger["index-t"] === ledger.t) return ledger.t;
    await Bun.sleep(50);
  }
  throw new Error("Fixture index did not reach its head");
};

const platform = Layer.mergeAll(BunFileSystem.layer, BunPath.layer, FetchHttpClient.layer);
const dirs: Array<string> = [];
const disposers: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const freePort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = Number(probe.url.port);
  probe.stop(true);
  return port;
};

type Store = Layer.Layer<Ledger | QueryGateway, unknown, never>;

/**
 * A bus serving MCP over one store, with an official SDK client. With `testClock`, the whole
 * bus runs on a TestClock that only `adjust` moves, so deadlines pass without waiting.
 */
const startBus = async (
  store: Store,
  options: { readonly testClock?: boolean; readonly onSleep?: (milliseconds: number) => void } = {}
) => {
  const port = freePort();
  const layer = Serve.layerHttp({ port, version: "test" }).pipe(
    Layer.provideMerge(
      layerBus("test-installation").pipe(Layer.provideMerge(store), Layer.provide(platform))
    )
  );
  const clock = Layer.effect(
    Clock.Clock,
    Effect.map(Clock.Clock, (underlying) => ({
      ...underlying,
      sleep: (duration: Duration.Duration) =>
        Effect.suspend(() => {
          options.onSleep?.(Duration.toMillis(duration));
          return underlying.sleep(duration);
        }),
    }))
  ).pipe(Layer.provideMerge(TestClock.layer()));
  const runtime = ManagedRuntime.make(
    options.testClock === true
      ? (layer.pipe(Layer.provideMerge(clock)) as unknown as typeof layer)
      : layer
  );
  await runtime.runPromise(Effect.void);
  /** A new MCP connection of its own to the same bus. */
  const connect = async () => {
    const connection = new Client({ name: "query-test", version: "1" });
    await connection.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`))
    );
    return connection;
  };
  const client = await connect();
  const { tools } = await client.listTools();
  const adjust = (duration: Duration.Input) => runtime.runPromise(TestClock.adjust(duration));
  const dispose = async () => {
    await client.close();
    await runtime.dispose();
  };
  disposers.push(dispose);
  const call = async (name: string, args: Json) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  const text = (result: CallToolResult) => {
    const [first] = result.content;
    return first?.type === "text" ? first.text : "";
  };
  const ok = async (name: string, args: Json = {}): Promise<Json> => {
    const result = await call(name, args);
    if (result.isError) throw new Error(`${name} refused: ${text(result)}`);
    expect(result.structuredContent).toEqual(JSON.parse(text(result)));
    return result.structuredContent as Json;
  };
  const refused = async (name: string, args: Json): Promise<string> => {
    const result = await call(name, args);
    if (!result.isError) throw new Error(`${name} answered: ${text(result)}`);
    return text(result);
  };
  const append = (...messages: ReadonlyArray<Message>) =>
    runtime.runPromise(
      Effect.flatMap(Ledger, (ledger) => Effect.forEach(messages, (m) => ledger.append(m)))
    );
  const run = (name: string, args: Json, extra: Json = {}) =>
    ok("bus_run_query", { name, args, ...extra });
  /** Every page of a traversal at one t. */
  const all = async (name: string, args: Json, extra: Json = {}) => {
    const pages = [await run(name, args, extra)];
    while (pages.at(-1)?.next !== undefined) {
      pages.push(await run(name, args, { cursor: pages.at(-1)?.next }));
    }
    return pages;
  };
  return {
    port,
    runtime,
    tools,
    client,
    connect,
    adjust,
    text,
    call,
    ok,
    refused,
    append,
    run,
    all,
    dispose,
  };
};

const flureeStore = (config: Config) => layerFluree(config).pipe(Layer.provide(platform));

let clock = Date.parse("2026-11-01T09:00:00.000Z");
const nextTs = () => {
  clock += 60_000;
  return new Date(clock).toISOString();
};
let serial = 0;
const id = (label: string) => {
  serial += 1;
  return `${label}-${String(serial).padStart(4, "0")}`;
};
const message = (fields: {
  readonly from: string;
  readonly to: ReadonlyArray<string>;
  readonly body: string;
  readonly id?: string;
  readonly ts?: string;
  readonly subject?: string;
  readonly replyTo?: string;
}) =>
  new Message({
    id: fields.id ?? id("m"),
    ts: fields.ts ?? nextTs(),
    from: fields.from,
    to: [...fields.to],
    kind: "message",
    body: fields.body,
    ...(fields.subject === undefined ? {} : { subject: fields.subject }),
    ...(fields.replyTo === undefined ? {} : { replyTo: fields.replyTo }),
    origin: new Origin({ host: "fixture-host", cwd: "/workspace" }),
  });
const presence = (
  from: string,
  status: "joined" | "left",
  extra: {
    readonly session?: string;
    readonly topics?: ReadonlyArray<string>;
    readonly runtime?: Presence["runtime"];
    readonly installation?: string;
    readonly codexThreadId?: string;
  } = {}
) =>
  new Message({
    id: id("p"),
    ts: nextTs(),
    from,
    to: ["*"],
    kind: "presence",
    body: `${from} ${status}`,
    presence: new Presence({
      runtime: extra.runtime ?? "codex",
      status,
      topics: [...(extra.topics ?? [])],
      ...(extra.session === undefined ? {} : { session: extra.session }),
      ...(extra.installation === undefined ? {} : { installation: extra.installation }),
      ...(extra.codexThreadId === undefined ? {} : { codexThreadId: extra.codexThreadId }),
      note: "public note",
    }),
  });
const encodeJson = Schema.encodeSync(MessageJson);
/** A damaged entry: typed and identified like any other, without bus:json or with junk in it. */
const damaged = (config: Config, json?: string) => {
  const m = message({ from: "claude/damaged", to: ["#damaged"], body: "damaged entry" });
  const { "bus:json": _, ...node } = toNode(m, "");
  return insertRaw(config, json === undefined ? node : { ...node, "bus:json": json }).then(
    () => m.id
  );
};
const ids = (rows: ReadonlyArray<Json>) => rows.map((row) => row.id);
const rowsOf = (pages: ReadonlyArray<Json>) => pages.flatMap((page) => page.rows as Array<Json>);

describe("catalogue", () => {
  test("bus_queries, the bus_run_query enum and dispatch name the same operations, and every example runs", async () => {
    const bus = await startBus(flureeStore(await freshLedger("catalogue")));
    const root = message({ from: "claude/a", to: ["codex/b"], body: "root" });
    await bus.append(root);
    const listing = await bus.ok("bus_queries");
    expect(listing.catalogueVersion).toBe(CATALOGUE_VERSION);
    expect(listing.headT).toBeGreaterThan(0);
    expect(listing.operations.map((operation: Json) => operation.name)).toEqual([
      ...operationNames,
    ]);
    const tool = bus.tools.find((candidate) => candidate.name === "bus_run_query");
    expect((tool?.inputSchema.properties?.name as Json | undefined)?.enum).toEqual([
      ...operationNames,
    ]);
    expect(tool?.inputSchema.properties?.maxPageBytes).toMatchObject({
      type: "integer",
      maximum: 524_288,
    });
    for (const operation of listing.operations as Array<Json>) {
      expect(operation.args.type).toBe("object");
      expect(operation.row.type).toBe("object");
      if (operation.name === "history") {
        const advertised = new AjvJsonSchemaValidator().getValidator(operation.args);
        const issueRef = { namespace: "linear/workspace", id: "Case-123" };
        expect(advertised({ issueRef }).valid).toBe(true);
        expect(
          advertised({ issueRef: { ...issueRef, url: "https://example.org/123" } }).valid
        ).toBe(false);
      }
      expect(operation.note.length).toBeGreaterThan(0);
      // Placeholders name a real message where the operation needs one.
      const args = JSON.parse(
        JSON.stringify(operation.example.args).replaceAll("<message id>", root.id)
      );
      const page = await bus.run(operation.example.name, args);
      expect(page.name).toBe(operation.name);
      expect(page.unit).toBe(operation.unit);
      expect(page.note).toBe(operation.note);
    }
    // Search's scoring is not fixed by t: what an agent reads says a traversal keeps one ranking,
    // a new search at the same t may not, and how a kept ranking ends. The note returned with
    // every page is the one compared above.
    const listed = (listing.operations as Array<Json>).find(
      (operation) => operation.name === "search"
    );
    expect({
      once: listed?.note.includes("The ranking is evaluated once"),
      newSearch: listed?.note.includes("a new search at the same t can rank differently"),
      held: listed?.note.includes("held by this bus until selection.expiresAt"),
      refusedNotShortened: listed?.note.includes("refused rather than shortened"),
      score: listed?.row.properties.score.description.includes(
        "a new search at the same t can score differently"
      ),
    }).toEqual({ once: true, newSearch: true, held: true, refusedNotShortened: true, score: true });
    expect(listing.raw.tool).toBe("bus_query");
    expect(await bus.refused("bus_run_query", { name: "nonsense" })).toContain("name");
    expect(
      await bus.refused("bus_run_query", { name: "history", args: { surprise: true } })
    ).toContain("Invalid args for history");
    expect(await bus.refused("bus_run_query", { name: "history", args: { limit: 201 } })).toContain(
      "Invalid args for history"
    );
  });

  test("a JSONL store refuses every query, and its presets, explicitly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-bus-query-jsonl-"));
    dirs.push(dir);
    const bus = await startBus(layerJsonl(join(dir, "ledger.jsonl")).pipe(Layer.provide(platform)));
    for (const [name, args] of [
      ["bus_run_query", { name: "history" }],
      ["bus_query", { query: "SELECT ?s WHERE { ?s bus:id ?o }" }],
      ["bus_queries", {}],
      ["bus_history", {}],
      ["bus_peers", {}],
    ] as const) {
      expect(await bus.refused(name, args)).toBe("Queries need the Fluree ledger.");
    }
  });
});

describe("entries", () => {
  test("history orders by commit, one row per entry, and pages forward and backward at one t", async () => {
    const config = await freshLedger("history");
    const bus = await startBus(flureeStore(config));
    const ts = nextTs();
    const first = message({ from: "claude/a", to: ["codex/b", "#review"], body: "one", ts });
    // The same ts: the commit decides the order, and the later write comes later.
    const second = message({ from: "codex/b", to: ["claude/a"], body: "two", ts });
    const third = message({ from: "claude/c", to: ["*"], body: "three" });
    const pin = () =>
      bus.runtime.runPromise(Effect.flatMap(QueryGateway, (gateway) => gateway.pin));
    await bus.append(first);
    const written = (await pin()).head;
    await bus.append(presence("claude/a", "joined", { session: "s" }));
    const selected = (await pin()).head;
    await bus.append(second, third);
    const current = (await pin()).head;

    // A message-only page can end at a presence. Its row still names the original write.
    expect(written).toBeLessThan(selected);
    expect(selected).toBeLessThan(current);
    const earlier = await bus.run("history", {}, { t: selected });
    expect(earlier).toMatchObject({ t: selected, currentHeadT: current, complete: true });
    expect(earlier.rows).toHaveLength(1);
    expect(earlier.rows[0]).toMatchObject({ id: first.id, t: written });

    const forward = await bus.all("history", { limit: 2 });
    expect(forward.map((page) => page.rows.length)).toEqual([2, 1]);
    expect(ids(rowsOf(forward))).toEqual([first.id, second.id, third.id]);
    expect(new Set(forward.map((page) => page.t)).size).toBe(1);
    expect(forward.map((page) => [page.exhausted, page.complete])).toEqual([
      [false, false],
      [true, true],
    ]);
    const [firstRow] = rowsOf(forward);
    expect(firstRow).toEqual({
      t: written,
      id: first.id,
      ts,
      from: "claude/a",
      to: ["codex/b", "#review"],
      kind: "message",
      body: "one",
      origin: { host: "fixture-host", cwd: "/workspace" },
    });

    const backward = await bus.all("history", { direction: "backward", limit: 2 });
    expect(ids(rowsOf(backward))).toEqual([third.id, second.id, first.id]);

    // A multi-recipient entry matched through two participants is still one row.
    const both = await bus.run("history", { participants: ["#review", "codex/b"] });
    expect(ids(both.rows)).toEqual([first.id, second.id]);
    const withPresence = await bus.run("history", { kinds: ["presence", "message"] });
    expect(withPresence.rows.map((row: Json) => row.kind)).toEqual([
      "message",
      "presence",
      "message",
      "message",
    ]);
    // Saved rows carry the public presence fields, never the session claim.
    expect(withPresence.rows[1].presence).toEqual({
      runtime: "codex",
      status: "joined",
      topics: [],
      note: "public note",
    });
    expect(JSON.stringify(withPresence)).not.toContain('"session"');
    const windowed = await bus.run("history", { fromTs: third.ts, toTs: nextTs() });
    expect(ids(windowed.rows)).toEqual([third.id]);
    expect(windowed.args).toEqual({
      fromTs: third.ts,
      toTs: expect.any(String),
      kinds: ["message"],
      direction: "forward",
      limit: 50,
    });
  });

  test("work history selects explicit references before paging, at one indexed commit across reopen", async () => {
    if (!flureeBin) throw new Error("Missing Fluree executable.");
    const server = await startFileFlureeServer(flureeBin);
    disposers.push(server.stop);
    const config = server.freshLedger("work-history");
    const bus = await startBus(flureeStore(config));
    const sender = { address: "codex/work", session: "sender-work" };
    const recipient = { address: "codex/b", session: "reader-work" };
    await bus.ok("bus_join", { ...sender, runtime: "claude", cwd: "/tmp" });
    await bus.ok("bus_join", { ...recipient, runtime: "claude", cwd: "/tmp" });
    const issueRef = { namespace: "linear/tenant", id: "CASE-71" };
    const prRef = { namespace: "github/github.com/org/repo", id: "286" };
    const before = await indexCut(config);
    expect((await bus.call("bus_history", { issueRef })).isError).toBe(true);
    expect(
      (
        await bus.call("bus_publish", {
          from: sender.address,
          session: sender.session,
          to: ["#review"],
          body: "must not be sent without the requested fields",
          issueRef: { ...issueRef, extra: "unsupported" },
        })
      ).isError
    ).toBe(true);
    expect(await indexCut(config)).toBe(before);
    const publish = async (fields: Json) =>
      (
        await bus.ok("bus_publish", {
          from: sender.address,
          session: sender.session,
          to: ["#review", "codex/b"],
          body: "CASE-71 and #286 in prose",
          ...fields,
        })
      ).id as string;
    const unrelated = await publish({});
    // An ignored selector can broaden a query or consume the very mail it meant to exclude.
    const afterPlain = await indexCut(config);
    for (const [name, input] of [
      ["bus_run_query", { name: "history", prRef }],
      ["bus_attention", { ...recipient, issueRef }],
      ["bus_read", { ...recipient, issueRef }],
      ["bus_wait", { ...recipient, prRef, timeoutSeconds: 0 }],
    ] as const)
      expect((await bus.call(name, input)).isError).toBe(true);
    expect(await indexCut(config)).toBe(afterPlain);
    expect(ids((await bus.ok("bus_read", { ...recipient, peek: true })).messages)).toEqual([
      unrelated,
    ]);
    const issue = await publish({ issueRef });
    const url = "https://example.org/CASE-71";
    await publish({ issueRef: { ...issueRef, namespace: "linear/other" } });
    const pr = await publish({ prRef });
    await publish({ prRef: issueRef });
    const both = await publish({ issueRef: { ...issueRef, url }, prRef, replyTo: issue });
    await publish({ prRef: { ...prRef, namespace: "github/github.com/org/other" } });
    const t = await indexCut(config);
    const args = { issueRef, limit: 1 };
    const first = await bus.run("history", args, { t });
    expect(first.rows).toMatchObject([{ id: issue, issueRef }]);
    expect(first.next).toBeString();
    expect(first.args.issueRef).toEqual(issueRef);
    expect(
      await bus.refused("bus_run_query", {
        name: "history",
        args: { prRef: issueRef, limit: 1 },
        cursor: first.next,
      })
    ).toContain("different args");
    expect(
      await bus.refused("bus_run_query", {
        name: "history",
        args: { issueRef: { ...issueRef, url } },
      })
    ).toContain("Invalid args");
    const later = await publish({ issueRef });
    expect(await indexCut(config)).toBeGreaterThan(t);
    await server.restart(flureeBin);
    const next = await bus.run("history", args, { cursor: first.next });
    expect(next).toMatchObject({
      t,
      exhausted: true,
      complete: false,
      damagedTotal: 0,
      rows: [{ id: both, issueRef: { ...issueRef, url }, prRef }],
    });
    expect(ids((await bus.run("history", { issueRef })).rows)).toEqual([issue, both, later]);
    const baseline = await bus.run("history", {}, { t });
    expect(baseline.complete).toBe(true);
    for (const [criteria, expected] of [
      [{ issueRef }, [issue, both]],
      [{ prRef }, [pr, both]],
      [{ issueRef, prRef }, [both]],
      [{ issueRef: { ...issueRef, id: "case-71" } }, []],
    ] as const) {
      const decoded = (baseline.rows as Json[]).filter((row) =>
        Object.entries(criteria).every(
          ([key, ref]) => row[key]?.namespace === ref.namespace && row[key]?.id === ref.id
        )
      );
      expect(ids(decoded)).toEqual([...expected]);
      for (const direction of ["forward", "backward"]) {
        const pages = await bus.all(
          "history",
          {
            ...criteria,
            participants: ["#review", "codex/b"],
            direction,
            limit: 1,
          },
          { t }
        );
        expect(pages).toHaveLength(Math.max(1, expected.length));
        expect(rowsOf(pages)).toEqual(direction === "forward" ? decoded : [...decoded].reverse());
        expect(pages.at(-1)).toMatchObject({
          exhausted: true,
          complete: false,
          damagedTotal: 0,
          t,
        });
      }
    }
    const linked = { id: both, issueRef: { ...issueRef, url }, prRef };
    expect((await bus.run("messages", { ids: [both] })).rows).toMatchObject([linked]);
    expect((await bus.run("thread", { id: issue })).rows).toMatchObject([{ id: issue }, linked]);
    expect((await bus.ok("bus_history")).messages).toContainEqual(expect.objectContaining(linked));
  }, 20_000);

  test("work history checks each projected match and cannot certify an omitted key", async () => {
    const config = await freshLedger("work-damage");
    const bus = await startBus(flureeStore(config));
    const issueRef = { namespace: "linear/team", id: "1" };
    const base = () => message({ from: "codex/a", to: ["codex/b"], body: "text" });
    const missing = base();
    const conflict = base();
    await insertRaw(config, toNode(missing, encodeJson(new Message({ ...missing, issueRef }))));
    await insertRaw(config, toNode(new Message({ ...conflict, issueRef }), encodeJson(conflict)));
    const page = await bus.run("history", { issueRef });
    expect(page).toMatchObject({
      rows: [],
      damaged: 1,
      damagedTotal: 1,
      exhausted: true,
      complete: false,
      damage: "checked",
    });
    expect(page.note).toContain("missing graph key");
    expect((await bus.run("messages", { ids: [missing.id] })).rows).toMatchObject([{ issueRef }]);
  });

  test("history and counts order window bounds as instants, however many fractional digits they spell", async () => {
    const bus = await startBus(flureeStore(await freshLedger("window-precision")));
    const at = (time: string) => `2026-11-04T${time}Z`;
    const entry = (time: string) =>
      message({ from: "claude/a", to: ["#w"], body: time, ts: at(time) });
    const early = entry("09:00:00.050");
    const middle = entry("09:00:00.120");
    await bus.append(early, middle, entry("09:00:00.200"));
    const answers: ReadonlyArray<readonly [string, string, ReadonlyArray<Message>]> = [
      // A whole second before a fractional one.
      [at("09:00:00"), at("09:00:00.100"), [early]],
      // One and two fractional digits.
      [at("09:00:00.1"), at("09:00:00.15"), [middle]],
      // Nanoseconds against milliseconds.
      [at("09:00:00.120000000"), at("09:00:00.2"), [middle]],
    ];
    for (const [fromTs, toTs, expected] of answers) {
      const history = await bus.run("history", { fromTs, toTs });
      expect(ids(history.rows)).toEqual(expected.map((entry) => entry.id));
      const counts = await bus.run("counts", {
        groupBy: ["sender"],
        unit: "message",
        fromTs,
        toTs,
      });
      expect(counts.total).toBe(expected.length);
    }
    const refusals: ReadonlyArray<readonly [string, string]> = [
      // Equal instants spelled differently: an empty window.
      [at("09:00:00.000"), at("09:00:00")],
      [at("09:00:00.1"), at("09:00:00.100000000")],
      // True inversions, whole and fractional.
      [at("09:00:01"), at("09:00:00")],
      [at("09:00:00.100"), at("09:00:00")],
      [at("09:00:00.15"), at("09:00:00.1")],
    ];
    for (const [fromTs, toTs] of refusals) {
      expect(
        await bus.refused("bus_run_query", { name: "history", args: { fromTs, toTs } })
      ).toContain("fromTs must be before toTs");
      expect(
        await bus.refused("bus_run_query", {
          name: "counts",
          args: { groupBy: ["sender"], unit: "message", fromTs, toTs },
        })
      ).toContain("fromTs must be before toTs");
    }
    // Spellings the pattern admits but no calendar has; Date.parse would roll each into a
    // later day, so 24:00 would order before the next midnight it names.
    for (const bound of ["2026-11-04T24:00:00Z", "2026-02-30T00:00:00Z", "2026-02-29T00:00:00Z"]) {
      for (const args of [
        { fromTs: bound },
        { groupBy: ["sender"], unit: "message", toTs: bound },
      ] as const) {
        const name = "groupBy" in args ? "counts" : "history";
        expect(await bus.refused("bus_run_query", { name, args })).toContain(
          `${bound} is not a valid instant`
        );
      }
    }
  });

  test("entries sharing one commit page by (t, id)", async () => {
    const config = await freshLedger("same-commit");
    const bus = await startBus(flureeStore(config));
    const pair = [
      message({ from: "claude/a", to: ["*"], body: "pair b", id: "pair-b" }),
      message({ from: "claude/a", to: ["*"], body: "pair a", id: "pair-a" }),
    ];
    await insertRaw(config, {
      "@context": toNode(pair[0] as Message, "")["@context"],
      "@graph": pair.map((m) => {
        const { "@context": _, ...node } = toNode(m, encodeJson(m));
        return node;
      }),
    });
    await bus.append(message({ from: "claude/a", to: ["*"], body: "after", id: "pair-c" }));
    const forward = await bus.all("history", { limit: 1 });
    expect(ids(rowsOf(forward))).toEqual(["pair-a", "pair-b", "pair-c"]);
    expect(rowsOf(forward)[0]?.t).toBe(rowsOf(forward)[1]?.t);
    const backward = await bus.all("history", { limit: 1, direction: "backward" });
    expect(ids(rowsOf(backward))).toEqual(["pair-c", "pair-b", "pair-a"]);
  });

  test("damaged entries are counted in place; an exhausted traversal that met one is not complete", async () => {
    const config = await freshLedger("damage");
    const bus = await startBus(flureeStore(config));
    const missing = await damaged(config);
    const junk = await damaged(config, "{not json");
    const clean = message({ from: "claude/a", to: ["#damaged"], body: "clean" });
    await bus.append(clean);
    const pages = await bus.all("history", { limit: 2 });
    expect(pages.map((page) => [page.rows.length, page.damaged, page.damagedTotal])).toEqual([
      [0, 2, 2],
      [1, 0, 2],
    ]);
    // A page of only damaged entries still advances.
    expect(pages[0]?.next).toBeDefined();
    expect(pages[0]?.damagedAt).toHaveLength(2);
    expect(pages.at(-1)).toMatchObject({ exhausted: true, complete: false, damage: "checked" });
    const lookup = await bus.run("messages", { ids: [clean.id, missing, junk, "absent-id"] });
    expect(ids(lookup.rows)).toEqual([clean.id]);
    expect(lookup).toMatchObject({ damaged: 2, notFound: ["absent-id"], complete: false });
    const counted = await bus.run("counts", { groupBy: ["sender"], unit: "message" });
    expect(counted).toMatchObject({
      damage: "not-checked",
      exhausted: true,
      complete: false,
      missingJson: 1,
      total: 3,
    });
  });

  test("an entry with two stored encodings is damaged once, and neither copy is chosen", async () => {
    const config = await freshLedger("two-json");
    const bus = await startBus(flureeStore(config));
    /** One node holding two different encodings of the same entry. */
    const doubled = async (first: Message, second: Message) => {
      const node = toNode(first, encodeJson(first));
      await insertRaw(config, { ...node, "bus:json": [encodeJson(first), encodeJson(second)] });
    };
    const twin = message({ from: "claude/a", to: ["#twin"], body: "twin doubled original" });
    const forged = message({ ...twin, to: [...twin.to], body: "twin doubled forgery" });
    await doubled(twin, forged);
    const clean = message({ from: "claude/b", to: ["#twin"], body: "clean", replyTo: twin.id });
    await bus.append(clean);
    const joined = presence("codex/twin", "joined", { session: "s-1" });
    const leaving = presence("codex/twin", "left", { session: "s-1" });
    const left = new Message({ ...leaving, id: joined.id, ts: joined.ts, to: [...leaving.to] });
    await doubled(joined, left);

    const history = await bus.all("history", { participants: ["#twin"], limit: 1 });
    expect(ids(rowsOf(history))).toEqual([clean.id]);
    expect(history.at(-1)).toMatchObject({ damagedTotal: 1, exhausted: true, complete: false });
    const backward = await bus.all("history", { participants: ["#twin"], direction: "backward" });
    expect(ids(rowsOf(backward))).toEqual([clean.id]);
    expect(backward.at(-1)).toMatchObject({ damagedTotal: 1, complete: false });
    const lookup = await bus.run("messages", { ids: [twin.id, clean.id] });
    expect(ids(lookup.rows)).toEqual([clean.id]);
    expect(lookup).toMatchObject({ damaged: 1, complete: false });
    const tree = await bus.run("thread", { id: clean.id });
    expect(ids(tree.rows)).toEqual([clean.id]);
    expect(tree).toMatchObject({ damaged: 1, members: 2, complete: false });
    const damagedFocus = await bus.run("thread", { id: twin.id });
    expect(ids(damagedFocus.rows)).toEqual([clean.id]);
    expect(damagedFocus).toMatchObject({ damaged: 1, members: 2, complete: false });
    let found = await bus.run("search", { text: "twin doubled" });
    for (let attempt = 0; attempt < 50 && found.damaged === 0; attempt++) {
      await Bun.sleep(100);
      found = await bus.run("search", { text: "twin doubled" });
    }
    expect(found).toMatchObject({ rows: [], damaged: 1 });
    // Peers carry activity, which no standing past the damaged presence can establish.
    expect(
      await bus.refused("bus_run_query", { name: "peers", args: { includeLeft: true } })
    ).toContain("could not be decoded");
  });

  for (const copies of [3, 4]) {
    test(`an entry with ${copies} stored encodings is damaged once at limit 1, never split across pages`, async () => {
      const config = await freshLedger(`copies-${copies}`);
      const bus = await startBus(flureeStore(config));
      /** One node holding `copies` decodable encodings of the same entry. */
      const stored = async (variants: ReadonlyArray<Message>) => {
        const [first] = variants as [Message];
        await insertRaw(config, {
          ...toNode(first, encodeJson(first)),
          "bus:json": variants.map((variant) => encodeJson(variant)),
        });
      };
      const range = Array.from({ length: copies }, (_, k) => k);
      const before = message({ from: "claude/a", to: ["#copies"], body: "copied entry before" });
      await bus.append(before);
      const multi = message({ from: "claude/a", to: ["#copies"], body: "copied entry multi" });
      await stored(
        range.map((k) => message({ ...multi, to: [...multi.to], body: `${multi.body} ${k}` }))
      );
      const after = message({
        from: "claude/b",
        to: ["#copies"],
        body: "copied entry after",
        replyTo: multi.id,
      });
      await bus.append(after);
      const joined = presence("codex/copies", "joined", { session: "s-1" });
      await stored(
        range.map(
          (k) =>
            new Message({
              ...joined,
              to: [...joined.to],
              body: `${joined.body} ${k}`,
            })
        )
      );
      const traversal = (pages: ReadonlyArray<Json>) => ({
        ids: ids(rowsOf(pages)),
        damaged: pages.map((page) => page.damaged).reduce((a: number, b: number) => a + b, 0),
        damagedTotal: pages.at(-1)?.damagedTotal,
        exhausted: pages.at(-1)?.exhausted,
      });
      const once = (order: Array<string>) => ({
        ids: order,
        damaged: 1,
        damagedTotal: 1,
        exhausted: true,
      });

      const args = { participants: ["#copies"], limit: 1 };
      expect(traversal(await bus.all("history", args))).toEqual(once([before.id, after.id]));
      expect(traversal(await bus.all("history", { ...args, direction: "backward" }))).toEqual(
        once([after.id, before.id])
      );
      expect(traversal(await bus.all("thread", { id: after.id, limit: 1 }))).toEqual(
        once([after.id])
      );
      expect(traversal([await bus.run("messages", { ids: [multi.id, before.id] })])).toEqual(
        once([before.id])
      );
      expect(
        await bus.refused("bus_run_query", { name: "peers", args: { includeLeft: true, limit: 1 } })
      ).toContain("could not be decoded");

      // Search pages by offset over stored copies: the entry's copies are consumed together.
      let found = traversal(await bus.all("search", { text: "copied entry", limit: 1 }));
      for (let attempt = 0; attempt < 50 && found.ids.length + found.damaged < 3; attempt++) {
        await Bun.sleep(100);
        found = traversal(await bus.all("search", { text: "copied entry", limit: 1 }));
      }
      expect([...found.ids].sort()).toEqual([before.id, after.id].sort());
      expect(found).toMatchObject({ damaged: 1, damagedTotal: 1, exhausted: true });
    });
  }

  test("messages keeps the asked order and resolves each id at t", async () => {
    const config = await freshLedger("messages");
    const bus = await startBus(flureeStore(config));
    const a = message({ from: "claude/a", to: ["codex/b"], body: "a" });
    const b = message({ from: "codex/b", to: ["claude/a"], body: "b" });
    await bus.append(a, b);
    const first = await bus.run("messages", { ids: [a.id] });
    expect(first.notFound).toEqual([]);
    expect(first).not.toHaveProperty("currentHeadT");
    expect(first).not.toHaveProperty("next");
    expect(first).not.toHaveProperty("damagedAt");
    const pinned = first.t;
    const later = message({ from: "claude/a", to: ["codex/b"], body: "later" });
    await bus.append(later);
    const page = await bus.run("messages", { ids: [b.id, later.id, a.id] }, { t: pinned });
    expect(ids(page.rows)).toEqual([b.id, a.id]);
    expect(page).toMatchObject({ notFound: [later.id], complete: true, currentHeadT: pinned + 1 });
    expect(
      await bus.refused("bus_run_query", { name: "messages", args: { ids: [a.id, a.id] } })
    ).toBe("ids has duplicates.");
  });

  test("exact lookups preserve literal canonical identities at one cut", async () => {
    const config = await freshLedger("exact-identities");
    const bus = await startBus(flureeStore(config));
    const uuid = message({
      from: "a",
      to: ["b"],
      body: "uuid",
      id: "01900000-0000-7000-8000-000000000001",
    });
    const slash = message({ from: "a", to: ["b"], body: "slash", id: "import/one" });
    const unicode = message({
      from: "b",
      to: ["a"],
      body: "unicode",
      id: "import-雪",
      replyTo: slash.id,
    });
    const composed = message({ from: "a", to: ["b"], body: "composed", id: "import-\u00e9" });
    const decomposed = message({ from: "a", to: ["b"], body: "decomposed", id: "import-e\u0301" });
    const variable = message({ from: "a", to: ["b"], body: "variable", id: "?request" });
    for (const entry of [uuid, slash, unicode, composed, decomposed, variable]) {
      await insertRaw(config, {
        ...toNode(entry, encodeJson(entry)),
        "@id": `urn:agent-bus:message:${entry.id}`,
      });
    }
    const first = await bus.run("messages", {
      ids: [unicode.id, uuid.id, slash.id, decomposed.id, composed.id, variable.id],
    });
    expect(first.rows.map((row: Json) => [row.id, row.body])).toEqual([
      [unicode.id, "unicode"],
      [uuid.id, "uuid"],
      [slash.id, "slash"],
      [decomposed.id, "decomposed"],
      [composed.id, "composed"],
      [variable.id, "variable"],
    ]);
    expect(first).toMatchObject({ notFound: [], damaged: 0, complete: true });
    const later = message({
      from: "a",
      to: ["b"],
      body: "later",
      id: "import/later",
      replyTo: slash.id,
    });
    await insertRaw(config, {
      ...toNode(later, encodeJson(later)),
      "@id": `urn:agent-bus:message:${later.id}`,
    });
    const pinned = await bus.run("messages", { ids: [later.id, slash.id] }, { t: first.t });
    expect(ids(pinned.rows)).toEqual([slash.id]);
    expect(pinned.notFound).toEqual([later.id]);
    const tree = await bus.run("thread", { id: unicode.id }, { t: first.t });
    expect(tree.rows.map((row: Json) => [row.id, row.body])).toEqual([
      [slash.id, "slash"],
      [unicode.id, "unicode"],
    ]);
    expect(tree).toMatchObject({ root: slash.id, members: 2, complete: true });
  });

  test("exact lookups report conflicting identity claims without cross-assigning", async () => {
    const config = await freshLedger("exact-damage");
    const bus = await startBus(flureeStore(config));
    const a = message({ from: "a", to: ["b"], body: "a", id: "claim-a" });
    const b = message({ from: "a", to: ["b"], body: "b", id: "claim-b" });
    const jsonMismatch = message({ from: "a", to: ["b"], body: "json mismatch", id: "claim-json" });
    const doubled = message({ from: "a", to: ["b"], body: "doubled", id: "claim-double" });
    const missingJson = message({ from: "a", to: ["b"], body: "missing", id: "claim-missing" });
    const missingId = message({ from: "a", to: ["b"], body: "missing id", id: "claim-no-id" });
    await insertRaw(config, { ...toNode(a, encodeJson(a)), "bus:id": b.id });
    await insertRaw(config, toNode(b, encodeJson(b)));
    await insertRaw(config, {
      ...toNode(jsonMismatch, encodeJson(jsonMismatch)),
      "bus:json": encodeJson(b),
    });
    await insertRaw(config, {
      ...toNode(doubled, encodeJson(doubled)),
      "bus:id": [doubled.id, "claim-alias"],
    });
    const { "bus:json": _, ...withoutJson } = toNode(missingJson, encodeJson(missingJson));
    await insertRaw(config, withoutJson);
    const { "bus:id": _id, ...withoutId } = toNode(missingId, encodeJson(missingId));
    await insertRaw(config, withoutId);
    for (const damagedId of [a.id, doubled.id, missingId.id]) {
      const lookup = await bus.run("messages", { ids: [damagedId] });
      expect(lookup).toMatchObject({ rows: [], notFound: [], damaged: 1, complete: false });
      expect(await bus.refused("bus_run_query", { name: "thread", args: { id: damagedId } })).toBe(
        `Message ${damagedId} has damaged identity at t=${lookup.t}.`
      );
    }
    const noId = await bus.run("messages", { ids: [missingId.id] });
    expect(noId).not.toHaveProperty("damagedAt");
    for (const damagedId of [jsonMismatch.id, missingJson.id]) {
      const lookup = await bus.run("messages", { ids: [damagedId] });
      expect(lookup).toMatchObject({ rows: [], notFound: [], damaged: 1, complete: false });
      const tree = await bus.run("thread", { id: damagedId });
      expect(tree).toMatchObject({ rows: [], damaged: 1, complete: false });
    }
    const together = await bus.run("messages", { ids: [a.id, b.id, "claim-alias"] });
    expect(together.rows.map((row: Json) => [row.id, row.body])).toEqual([[b.id, "b"]]);
    expect(together).toMatchObject({ damaged: 1, notFound: ["claim-alias"], complete: false });
    const bOnly = await bus.run("messages", { ids: [b.id] });
    expect(bOnly.rows.map((row: Json) => [row.id, row.body])).toEqual([[b.id, "b"]]);
  });

  test("exact lookups do not resolve other namespaces or encoded aliases", async () => {
    const config = await freshLedger("exact-decoys");
    const bus = await startBus(flureeStore(config));
    const foreign = message({ from: "a", to: ["b"], body: "foreign", id: "foreign" });
    const encoded = message({ from: "a", to: ["b"], body: "encoded", id: "alias/slash" });
    await insertRaw(config, {
      ...toNode(foreign, encodeJson(foreign)),
      "@id": "urn:other:foreign",
    });
    await insertRaw(config, {
      ...toNode(encoded, encodeJson(encoded)),
      "@id": "urn:agent-bus:message:alias%2Fslash",
    });
    const lookup = await bus.run("messages", { ids: [foreign.id, encoded.id] });
    expect(lookup).toMatchObject({
      rows: [],
      notFound: [foreign.id, encoded.id],
      damaged: 0,
      complete: true,
    });
    expect(await bus.refused("bus_run_query", { name: "thread", args: { id: encoded.id } })).toBe(
      `Message ${encoded.id} is not in the ledger at t=${lookup.t}.`
    );
    const suspicious = 'bad\" ) (filter true)';
    const control = message({ from: "a", to: ["b"], body: "control", id: "control" });
    await bus.append(control);
    const safe = await bus.run("messages", { ids: [suspicious, control.id] });
    expect(safe).toMatchObject({ notFound: [suspicious], damaged: 0 });
    expect(ids(safe.rows)).toEqual([control.id]);
  });

  test("thread is the reply tree from its nearest reachable top; a missing target cuts it", async () => {
    const config = await freshLedger("thread");
    const bus = await startBus(flureeStore(config));
    const root = message({ from: "claude/a", to: ["#t"], body: "root" });
    const reply = message({ from: "codex/b", to: ["claude/a"], body: "reply", replyTo: root.id });
    const nested = message({
      from: "claude/a",
      to: ["codex/b"],
      body: "nested",
      replyTo: reply.id,
    });
    const sibling = message({
      from: "claude/c",
      to: ["claude/a"],
      body: "sibling",
      replyTo: root.id,
    });
    const unrelated = message({ from: "claude/c", to: ["*"], body: "unrelated" });
    const orphan = message({ from: "claude/c", to: ["*"], body: "orphan", replyTo: "never-sent" });
    const orphanReply = message({ from: "claude/a", to: ["*"], body: "o2", replyTo: orphan.id });
    await bus.append(root, reply, unrelated, nested, sibling, orphan, orphanReply);
    const pages = await bus.all("thread", { id: nested.id, limit: 2 });
    expect(ids(rowsOf(pages))).toEqual([root.id, reply.id, nested.id, sibling.id]);
    expect(pages[0]).toMatchObject({ root: root.id, members: 4, missingReplyTargets: [] });
    expect(pages.at(-1)).toMatchObject({ exhausted: true, complete: true });
    const dangling = await bus.run("thread", { id: orphanReply.id });
    expect(ids(dangling.rows)).toEqual([orphan.id, orphanReply.id]);
    expect(dangling).toMatchObject({ members: 2, missingReplyTargets: ["never-sent"] });
    expect(dangling.root).toBeUndefined();
    const before = dangling.t;
    const late = message({ from: "claude/a", to: ["*"], body: "late" });
    await bus.append(late);
    expect(
      await bus.refused("bus_run_query", { name: "thread", args: { id: late.id }, t: before })
    ).toBe(`Message ${late.id} is not in the ledger at t=${before}.`);
  });

  test("search ranks matches at one t and is never complete", async () => {
    const config = await freshLedger("search");
    const bus = await startBus(flureeStore(config));
    await bus.append(
      message({ from: "claude/a", to: ["*"], body: "Deploying the adapters now" }),
      message({ from: "claude/a", to: ["*"], body: "unrelated", subject: "adapter" }),
      message({ from: "codex/b", to: ["*"], body: "lunch" })
    );
    let page = await bus.run("search", { text: "deploy adapter" });
    for (let attempt = 0; attempt < 50 && page.rows.length < 2; attempt++) {
      await Bun.sleep(100);
      page = await bus.run("search", { text: "deploy adapter" });
    }
    expect(page.rows.map((row: Json) => row.body)).toEqual([
      "Deploying the adapters now",
      "unrelated",
    ]);
    expect(page.rows[1].subject).toBe("adapter");
    expect(page.rows[0].score).toBeGreaterThan(page.rows[1].score);
    expect(page).toMatchObject({ unit: "ranked match", exhausted: true, complete: false });
    const literal = await bus.run("search", { text: '") (bind ?x' });
    expect(literal.rows).toEqual([]);
    const narrowed = await bus.run("search", { text: "deploy adapter", participants: ["codex/b"] });
    expect(narrowed.rows).toEqual([]);
  });

  test("participant-filtered search is the unfiltered ranking narrowed to its participants, each stored entry once, paged by entries", async () => {
    const config = await freshLedger("search-participants");
    const bus = await startBus(flureeStore(config));
    const [a, b, c] = ["claude/a", "codex/b", "claude/c"];
    const clean = {
      self: message({ from: a, to: [a], body: "kiwi self send" }),
      both: message({ from: b, to: [a, b], body: "kiwi to both" }),
      repeated: message({ from: c, to: [b, b], body: "kiwi repeated recipient" }),
      topic: message({ from: c, to: ["#t"], body: "kiwi topic" }),
      senderOnly: message({ from: a, to: [c], body: "kiwi sender only" }),
      recipientOnly: message({ from: c, to: [b], body: "kiwi recipient only" }),
      bodySubject: message({ from: b, to: [c], body: "kiwi kiwi kiwi body", subject: "kiwi" }),
      subjectOnly: message({ from: b, to: [a], body: "plain words", subject: "kiwi" }),
      unrelated: message({ from: c, to: ["claude/d"], body: "kiwi unrelated" }),
    };
    await bus.append(...Object.values(clean));
    // Each membership row (a sends, a and b receive) and text row (body and subject) of one
    // stored copy must fold into that copy, and its three copies into one damaged entry.
    const multi = message({ from: a, to: [a, b], body: "kiwi copied", subject: "kiwi copied" });
    await insertRaw(config, {
      ...toNode(multi, encodeJson(multi)),
      "bus:json": [0, 1, 2].map((k) =>
        encodeJson(new Message({ ...multi, to: [...multi.to], body: `${multi.body} ${k}` }))
      ),
    });
    const missing = message({ from: b, to: [a], body: "kiwi missing json" });
    const { "bus:json": _, ...missingNode } = toNode(missing, "");
    await insertRaw(config, missingNode);
    const junk = message({ from: a, to: ["#t"], body: "kiwi junk json" });
    await insertRaw(config, { ...toNode(junk, ""), "bus:json": "{not json" });
    const late = {
      inScope: message({ from: a, to: [b], body: "kiwi late" }),
      unrelated: message({ from: c, to: ["claude/d"], body: "kiwi late unrelated" }),
    };
    await bus.append(...Object.values(late));

    const entries = Object.keys(clean).length + Object.keys(late).length + 3;
    let everything = await bus.run("search", { text: "kiwi", limit: 50 });
    for (
      let attempt = 0;
      attempt < 50 && everything.rows.length + everything.damaged < entries;
      attempt++
    ) {
      await Bun.sleep(100);
      everything = await bus.run("search", { text: "kiwi", limit: 50 });
    }
    expect(everything.rows.length + everything.damaged).toBe(entries);
    expect(everything).toMatchObject({ exhausted: true });
    // Scores rest on corpus statistics, so the oracle is the complete unfiltered ranking at the
    // same t, narrowed by each decoded row's own sender and recipients.
    const pinned = { t: everything.t };
    const narrowedTo = (participants: ReadonlyArray<string>) =>
      (everything.rows as Array<Json>).filter(
        (row) =>
          participants.includes(row.from) ||
          (row.to as Array<string>).some((to) => participants.includes(to))
      );

    const cases = [
      {
        participants: [a, b],
        ids: [
          clean.self,
          clean.both,
          clean.repeated,
          clean.senderOnly,
          clean.recipientOnly,
          clean.bodySubject,
          clean.subjectOnly,
          late.inScope,
        ],
        damaged: 3,
      },
      {
        participants: [a],
        ids: [clean.self, clean.both, clean.senderOnly, clean.subjectOnly, late.inScope],
        damaged: 3,
      },
      {
        participants: [b],
        ids: [
          clean.both,
          clean.repeated,
          clean.recipientOnly,
          clean.bodySubject,
          clean.subjectOnly,
          late.inScope,
        ],
        damaged: 2,
      },
      { participants: ["#t"], ids: [clean.topic], damaged: 1 },
      { participants: ["claude/x"], ids: [], damaged: 0 },
    ];
    for (const expected of cases) {
      const page = await bus.run(
        "search",
        { text: "kiwi", participants: expected.participants, limit: 50 },
        pinned
      );
      expect(page.rows).toEqual(narrowedTo(expected.participants));
      expect(ids(page.rows).sort()).toEqual(expected.ids.map((m) => m.id).sort());
      expect(page).toMatchObject({ damaged: expected.damaged, exhausted: true, complete: false });
    }

    // Paged one or two at a time, the traversal is the same ranking, and positions count entries:
    // the copied entry is consumed whole, as one damaged item, not one per stored copy or text row.
    const offsetOf = (cursor: string) =>
      JSON.parse(Buffer.from(cursor.slice(4), "base64url").toString()).p.offset as number;
    for (const limit of [1, 2]) {
      // Three absent tokens must leave the same ordered selection and damage across pages.
      const participants = limit === 1 ? [a, b] : ["?p", "codex/absent", 'codex/"b"', a, b];
      const pages = await bus.all("search", { text: "kiwi", participants, limit }, pinned);
      expect(rowsOf(pages)).toEqual(narrowedTo([a, b]));
      expect(ids(rowsOf(pages))).not.toContain(multi.id);
      expect(pages.map((page) => page.damaged).reduce((x: number, y: number) => x + y, 0)).toBe(3);
      expect(pages.at(-1)).toMatchObject({ damagedTotal: 3, exhausted: true });
      if (limit === 1) {
        const steps = pages
          .filter((page) => page.next !== undefined)
          .map(
            (page, k, paged) => offsetOf(page.next) - (k === 0 ? 0 : offsetOf(paged[k - 1]?.next))
          );
        expect(steps.filter((step) => step !== 1)).toEqual([]);
        // A client still holding the result schema from before selection existed accepts these
        // pages: the SDK's own validator, given that schema, finds every one valid.
        const current = bus.tools.find((tool) => tool.name === "bus_run_query")
          ?.outputSchema as JsonSchemaType;
        const { selection: _selection, ...before } = current.properties ?? {};
        const cached = new AjvJsonSchemaValidator().getValidator({
          ...current,
          properties: before,
        });
        expect(typeof pages[0]?.selection?.expiresAt).toBe("string");
        const advertised = new AjvJsonSchemaValidator().getValidator(current);
        expect(pages.map((page) => [cached(page).valid, advertised(page).valid])).toEqual(
          pages.map(() => [true, true])
        );
      }
    }
  });

  test("search preserves title matches and participant membership after the index passes the cut", async () => {
    const fluree = await startFileFlureeServer();
    disposers.push(fluree.stop);
    const config = fluree.freshLedger("search-participant-terms");
    const bus = await startBus(flureeStore(config));
    const participant = "urn:qualification:participant";
    const text = "participanttermcanary";
    const fixtureMessage = () => message({ from: "claude/a", to: [participant], body: text });
    const plain = fixtureMessage();
    const iri = fixtureMessage();
    const language = fixtureMessage();
    const uri = fixtureMessage();
    const variableLike = fixtureMessage();
    await bus.append(plain);
    const title = message({ from: "claude/a", to: [participant], body: "absent", subject: text });
    const { "bus:body": _body, ...titleOnly } = toNode(title, encodeJson(title));
    await insertRaw(config, titleOnly);
    for (const [record, recipient] of [
      [iri, { "@id": participant }],
      [language, { "@value": participant, "@language": "en" }],
      [uri, { "@value": participant, "@type": "xsd:anyURI" }],
      [variableLike, "?text"],
    ] as const) {
      await insertRaw(config, { ...toNode(record, encodeJson(record)), "bus:to": recipient });
    }
    const pin = { t: await indexCut(config) };
    const unscoped = await bus.run("search", { text }, pin);
    expect(ids(unscoped.rows).sort()).toEqual(
      [plain, title, iri, language, uri, variableLike].map((record) => record.id).sort()
    );
    // Remove the only matching property of one node and bring a different node into scope.
    const updated = await fetch(
      `${config.url}/v1/fluree/update?ledger=${encodeURIComponent(config.ledger)}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          "@context": titleOnly["@context"],
          delete: { "@id": titleOnly["@id"], "bus:subject": text },
          // Leave another subject indexed. Removing the entire field's corpus also removes
          // its scores from fresh searches at the old commit, even if the text is visible.
          insert: {
            "@id": `urn:agent-bus:message:${uri.id}`,
            "bus:to": participant,
            "bus:subject": "ordinary weather",
          },
        }),
      }
    );
    await updated.arrayBuffer();
    expect(updated.ok).toBe(true);
    expect(await indexCut(config)).toBeGreaterThan(pin.t);
    const allAtPin = await bus.run("search", { text }, pin);
    expect(ids(allAtPin.rows).sort()).toEqual(ids(unscoped.rows).sort());
    const historical = await bus.run("search", { text, participants: [participant] }, pin);
    expect(historical).toMatchObject({ t: pin.t, complete: false, damaged: 0, exhausted: true });
    expect(ids(historical.rows).sort()).toEqual([plain.id, title.id].sort());
    const current = await bus.run("search", { text, participants: [participant] });
    expect(ids(current.rows).sort()).toEqual([plain.id, uri.id].sort());
    const mixed = [
      ...Array.from({ length: 48 }, (_, i) => `codex/absent-${i}`),
      "?text",
      participant,
    ];
    const wide = await bus.run("search", { text, participants: mixed }, pin);
    expect(ids(wide.rows).sort()).toEqual([plain.id, title.id, variableLike.id].sort());
  });
});

describe("aggregates and peers", () => {
  test("counts groups distinct messages or recipient pairs and never claims completeness", async () => {
    const bus = await startBus(flureeStore(await freshLedger("counts")));
    await bus.append(
      message({
        from: "claude/a",
        to: ["codex/b", "#t"],
        body: "1",
        ts: "2026-11-02T23:59:00.000Z",
      }),
      message({ from: "claude/a", to: ["codex/b"], body: "2", ts: "2026-11-03T00:01:00.000Z" }),
      message({ from: "codex/b", to: ["*"], body: "3", ts: "2026-11-03T08:00:00.000Z" })
    );
    const byDay = await bus.run("counts", { groupBy: ["day", "sender"], unit: "message" });
    expect(byDay.rows).toEqual([
      { sender: "claude/a", day: "2026-11-02", count: 1 },
      { sender: "claude/a", day: "2026-11-03", count: 1 },
      { sender: "codex/b", day: "2026-11-03", count: 1 },
    ]);
    expect(byDay).toMatchObject({
      args: { groupBy: ["sender", "day"], unit: "message", limit: 200 },
      total: 3,
      missingJson: 0,
      damage: "not-checked",
      exhausted: true,
      complete: false,
    });
    const pairs = await bus.run("counts", {
      groupBy: ["recipient"],
      unit: "recipient-pair",
      participants: ["codex/b", "#t"],
    });
    // Participants match senders too: codex/b's broadcast is in scope.
    expect(pairs.rows).toEqual([
      { recipient: "#t", count: 1 },
      { recipient: "*", count: 1 },
      { recipient: "codex/b", count: 2 },
    ]);
    expect(pairs.total).toBe(4);
    const paged = await bus.all("counts", {
      groupBy: ["sender", "day"],
      unit: "message",
      limit: 2,
    });
    expect(rowsOf(paged)).toEqual(byDay.rows);
  });

  test("peers folds the presences visible at t, ignoring those without a session", async () => {
    const bus = await startBus(flureeStore(await freshLedger("peers")));
    await bus.append(
      presence("claude/a", "joined", { session: "sa", topics: ["review"] }),
      presence("codex/legacy", "joined"),
      presence("codex/b", "joined", { session: "sb" })
    );
    const before = (await bus.run("peers", {})).t;
    await bus.append(presence("claude/a", "left", { session: "sa" }));
    const now = await bus.run("peers", {});
    expect(now.rows.map((row: Json) => row.address)).toEqual(["codex/b"]);
    const everyone = await bus.run("peers", { includeLeft: true });
    expect(everyone.rows.map((row: Json) => [row.address, row.status, row.wake])).toEqual([
      ["claude/a", "left", undefined],
      ["codex/b", "joined", "no-installation-or-codex-thread"],
    ]);
    // A historical cut decodes the presences of that cut, never today's.
    const then = await bus.run("peers", {}, { t: before });
    expect(then.rows).toEqual([
      {
        address: "claude/a",
        runtime: "codex",
        status: "joined",
        topics: ["review"],
        since: expect.any(String),
        t: expect.any(Number),
        note: "public note",
        wake: "no-installation-or-codex-thread",
        activity: "active",
        activeSince: expect.any(String),
        mutes: [],
      },
      expect.objectContaining({ address: "codex/b", status: "joined" }),
    ]);
    expect(then).toMatchObject({ complete: true, currentHeadT: before + 1 });
    const preset = await bus.ok("bus_peers");
    expect(preset.peers.map((peer: Json) => peer.address)).toEqual(["codex/b"]);
  });

  test("peers shows a wake standing only when every presence at t was read", async () => {
    const config = await freshLedger("peers-wake");
    const bus = await startBus(flureeStore(config));
    const installation = "installation-not-shown";
    await bus.append(
      presence("claude/hooked", "joined", { session: "s1", runtime: "claude", installation }),
      presence("claude/legacy", "joined", { session: "s2", runtime: "claude" }),
      presence("codex/threaded", "joined", {
        session: "s3",
        installation,
        codexThreadId: "s3",
      }),
      presence("codex/unthreaded", "joined", { session: "s4", installation }),
      presence("human/h", "joined", { session: "s5", runtime: "human" }),
      presence("codex/gone", "joined", { session: "s6", installation, codexThreadId: "s6" })
    );
    await bus.append(presence("codex/gone", "left", { session: "s6" }));
    const standings = (page: Json) => page.rows.map((row: Json) => [row.address, row.wake]);
    const complete = await bus.run("peers", { includeLeft: true });
    expect(standings(complete)).toEqual([
      ["claude/hooked", "recorded"],
      ["claude/legacy", "no-installation"],
      ["codex/gone", undefined],
      ["codex/threaded", "recorded"],
      ["codex/unthreaded", "no-codex-thread"],
      ["human/h", "interactive"],
    ]);
    expect(JSON.stringify(complete)).not.toContain(installation);
    const preset = await bus.ok("bus_peers");
    expect(preset.peers.map((peer: Json) => [peer.address, peer.wake])).toEqual(
      standings(complete).filter(([address]: [string]) => address !== "codex/gone")
    );

    // One presence id claimed twice at one commit: the fold can't tell which is the newest, and
    // the same read refuses the cut rather than show a standing from either.
    const renewed = presence("claude/legacy", "joined", {
      session: "s2",
      runtime: "claude",
      installation,
    });
    const left = presence("claude/legacy", "left", { session: "s2", runtime: "claude" });
    const twin = new Message({ ...left, id: renewed.id });
    await insertRaw(config, [
      toNode(renewed, encodeJson(renewed)),
      { ...toNode(twin, encodeJson(twin)), "@id": `${toNode(twin, "")["@id"]}-twin` },
    ]);
    expect(await bus.refused("bus_run_query", { name: "peers", args: {} })).toMatch(
      /^A ledger entry at t=\d+ could not be decoded\.$/
    );
    expect(await bus.refused("bus_peers", {})).toMatch(/could not be decoded/);

    // A typed presence without an id may be any address's newest state. The same read that folds
    // activity refuses the cut, so no standing is ever shown from a superseded join.
    const hidden = presence("claude/legacy", "joined", {
      session: "s2",
      runtime: "claude",
      installation,
    });
    const { "bus:id": _id, ...withoutId } = toNode(hidden, encodeJson(hidden));
    await insertRaw(config, withoutId);
    expect(await bus.refused("bus_run_query", { name: "peers", args: {} })).toMatch(
      /^A ledger entry at t=\d+ could not be decoded\.$/
    );
    expect(await bus.refused("bus_peers", {})).toMatch(/could not be decoded/);
    // The earlier cut was complete and still shows them.
    expect(standings(await bus.run("peers", { includeLeft: true }, { t: complete.t }))).toEqual(
      standings(complete)
    );
  });

  test("director-dm-volume counts distinct direct mail per UTC day beside observed traffic", async () => {
    const bus = await startBus(flureeStore(await freshLedger("director")));
    const director = "lead/d";
    const at = (ts: string, from: string, to: ReadonlyArray<string>, body = "m") =>
      message({ from, to, body, ts });
    // Each branch has a day of its own in the window 2026-12-01 to 2026-12-08 (exclusive).
    await bus.append(
      // Before the window, by a millisecond.
      at("2026-11-30T23:59:59.999Z", director, ["codex/x"]),
      // 12-01, at the window's first instant: one direct message.
      at("2026-12-01T00:00:00.000Z", director, ["codex/x"]),
      // 12-02, several in one day: mixed direct and topic recipients count once each, and the
      // director's topic-only message is concern traffic, not direct mail.
      at("2026-12-02T10:00:00.000Z", director, ["codex/w", "codex/x", "#ops"]),
      at("2026-12-02T11:00:00.000Z", director, ["codex/w"]),
      at("2026-12-02T12:00:00.000Z", director, ["codex/x", "#other"]),
      at("2026-12-02T13:00:00.000Z", director, ["codex/w"]),
      at("2026-12-02T14:00:00.000Z", director, ["#ops"]),
      // 12-03: an outside sender to a concern topic is observed traffic alone.
      at("2026-12-03T10:00:00.000Z", "codex/outsider", ["#ops"]),
      // 12-04: only traffic that reaches an excluded topic, so no row.
      at("2026-12-04T10:00:00.000Z", director, ["codex/w", "#noise"]),
      at("2026-12-04T11:00:00.000Z", "codex/x", ["#noise"]),
      at("2026-12-04T12:00:00.000Z", "codex/outsider", ["#ops", "#noise"]),
      // 12-05: only unrelated traffic, so no row.
      at("2026-12-05T10:00:00.000Z", "codex/outsider", ["codex/other"]),
      at("2026-12-05T11:00:00.000Z", director, ["#elsewhere"]),
      at("2026-12-05T12:00:00.000Z", director, ["codex/other"]),
      // 12-06: nothing. 12-07, at its last millisecond: a cohort address to an unrelated topic.
      at("2026-12-07T23:59:59.999Z", "codex/w", ["#random"]),
      // At toDay's midnight, outside the window.
      at("2026-12-08T00:00:00.000Z", director, ["codex/x"])
    );
    const window = {
      director,
      cohort: ["codex/x", "codex/w"],
      concernTopics: ["#ops"],
      excludeTopics: ["#noise"],
    };
    const page = await bus.run("director-dm-volume", {
      ...window,
      fromDay: "2026-12-01",
      toDay: "2026-12-08",
    });
    expect(page.rows).toEqual([
      { day: "2026-12-01", directorToCohort: 1, observedTraffic: true },
      { day: "2026-12-02", directorToCohort: 4, observedTraffic: true },
      { day: "2026-12-03", directorToCohort: 0, observedTraffic: true },
      { day: "2026-12-07", directorToCohort: 0, observedTraffic: true },
    ]);
    expect(page).toMatchObject({
      totals: { directorToCohort: 5, observedTrafficDays: 4, ratio: 1.25 },
      missingJson: 0,
      damage: "not-checked",
      exhausted: true,
      complete: false,
      args: { cohort: ["codex/w", "codex/x"] },
    });
    expect(page.next).toBeUndefined();
    // A window with no traffic at all has no rows and no ratio.
    const empty = await bus.run("director-dm-volume", {
      ...window,
      fromDay: "2026-12-10",
      toDay: "2026-12-12",
    });
    expect(empty.rows).toEqual([]);
    expect(empty).toMatchObject({
      totals: { directorToCohort: 0, observedTrafficDays: 0, ratio: null },
      missingJson: 0,
      exhausted: true,
    });
    expect(
      await bus.refused("bus_run_query", {
        name: "director-dm-volume",
        args: {
          director: "lead/d",
          cohort: ["lead/d"],
          concernTopics: [],
          fromDay: "2026-11-01",
          toDay: "2026-11-02",
        },
      })
    ).toBe("The director cannot be in the cohort.");
  });

  test("director-dm-volume answers whole or refuses: never trimmed rows or a cursor", async () => {
    const config = await freshLedger("director-oversize");
    const bus = await startBus(flureeStore(config));
    // 50 cohort addresses and 50 topics of 450 characters each, and traffic on all 366 days.
    const long = (prefix: string, i: number) =>
      `${prefix}${"q".repeat(450 - prefix.length - 3)}${String(i).padStart(3, "0")}`;
    const cohort = Array.from({ length: 50 }, (_, i) => long("codex/", i));
    const concernTopics = Array.from({ length: 50 }, (_, i) => long("#", i));
    const first = Date.parse("2027-01-01T12:00:00.000Z");
    const daily = Array.from({ length: 366 }, (_, day) =>
      message({
        from: cohort[0] as string,
        to: ["#daily"],
        body: `day ${day}`,
        ts: new Date(first + day * 86_400_000).toISOString(),
      })
    );
    await insertRaw(config, {
      "@context": toNode(daily[0] as Message, "")["@context"],
      "@graph": daily.map((m) => {
        const { "@context": _, ...node } = toNode(m, encodeJson(m));
        return node;
      }),
    });
    const args = { director: "lead/d", cohort, concernTopics, fromDay: "2027-01-01" };
    expect(
      await bus.refused("bus_run_query", {
        name: "director-dm-volume",
        args: { ...args, toDay: "2028-01-02" },
      })
    ).toBe(
      "The director-dm-volume result exceeds the 65536-byte limit and has no pages; narrow the window, cohort or topics."
    );
    // A narrower window answers whole: every day's row, with totals over exactly those rows.
    const month = await bus.run("director-dm-volume", { ...args, toDay: "2027-01-31" });
    expect(month.rows).toHaveLength(30);
    expect(month.rows[29]).toEqual({
      day: "2027-01-30",
      directorToCohort: 0,
      observedTraffic: true,
    });
    expect(month).toMatchObject({
      totals: { directorToCohort: 0, observedTrafficDays: 30, ratio: 0 },
      exhausted: true,
    });
    expect(month.next).toBeUndefined();
  });
});

describe("snapshots and cursors", () => {
  test("nested reads preserve the selected commit and overflow marker and reject a conflicting pin before dispatch", async () => {
    const cut = { head: 4, incarnation: "genesis" };
    const marker = new LedgerError({ message: "overflow" });
    const calls: unknown[][] = [];
    const gateway = QueryGateway.of({
      ...ledgerReads(Effect.succeed(cut)),
      jsonld: (...args) => Effect.sync(() => calls.push(args)),
      sparql: () => Effect.die("unexpected SELECT"),
    });
    const page = atCommit(gateway, { cut, commit: "selected" });
    const body = { select: ["?id"] };
    await Effect.runPromise(page.jsonld(4, body, marker));
    await Effect.runPromise(page.jsonld(4, body, marker, "selected"));
    for (const read of [page.jsonld(3, body), page.jsonld(4, body, marker, "other")]) {
      const error = await Effect.runPromise(Effect.flip(read));
      expect(error.message).toBe("The requested commit changed during this query.");
    }
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toEqual([4, body, marker, "selected"]);
      expect(call[2]).toBe(marker);
    }
  });

  test("a restored branch with the same genesis, height and message ids cannot supply page two", async () => {
    const fluree = await startFileFlureeServer();
    disposers.push(fluree.stop);
    const config = fluree.freshLedger("cursor-branch");
    const bus = await startBus(flureeStore(config));
    const genesis = await bus.run("history", {});
    expect(genesis.t).toBe(1);
    await fluree.coldCopy("genesis");

    const entries = [1, 2, 3].map((index) =>
      message({ from: "claude/a", to: ["codex/b"], body: `apricot ${index}` })
    );
    const first = entries[0] as Message;
    const write = (rows: ReadonlyArray<Message>) =>
      insertRaw(config, {
        "@context": toNode(first, encodeJson(first))["@context"],
        "@graph": rows.map((row) => {
          const { "@context": _, ...node } = toNode(row, encodeJson(row));
          return node;
        }),
      });
    await write(entries);
    // Full-text search needs an indexed first page before a restore can test its ranking.
    expect(await indexCut(config)).toBe(genesis.t + 1);
    const native = (head: number) =>
      bus.runtime.runPromise(
        Effect.flatMap(Ledger, (ledger) =>
          ledger.sourceCommitAt({ head, incarnation: genesis.ledger })
        )
      );
    const original = await native(genesis.t + 1);
    // A new writer checks the serving anchor and the independently retained recovery point.
    // Use a fresh layer for each preflight. Only the query reader survives the switch.
    const binding: ServeBinding = {
      version: 1,
      installation: crypto.randomUUID(),
      url: config.url,
      ledger: config.ledger,
      incarnation: genesis.ledger,
      era: 1,
      anchor: { head: genesis.t, commit: genesis.ledger },
    };
    const recovery = { head: genesis.t + 1, commit: original };
    const laterBinding = { ...binding, anchor: recovery };
    const verify = (target: ServeBinding, point?: ServeBinding["anchor"]) =>
      Effect.runPromise(
        verifyServeHistory(target, point).pipe(Effect.provide(flureeStore(config)))
      );
    await verify(laterBinding);
    await verify(binding, recovery);
    const plans = [
      { name: "history", args: { direction: "forward", limit: 1 } },
      { name: "search", args: { text: "apricot", limit: 1 } },
    ];
    const pages = [];
    for (const { name, args } of plans) {
      const page = await bus.run(name, args);
      expect(page).toMatchObject({ ledger: genesis.ledger, t: genesis.t + 1 });
      expect(page.next, name).toBeString();
      const second = await bus.run(name, args, { cursor: page.next });
      expect(second.rows[0].body).toStartWith("apricot ");
      pages.push({ name, args, cursor: page.next, rows: second.rows });
    }
    await bus.append(message({ from: "claude/a", to: ["codex/b"], body: "apricot later" }));
    await fluree.coldCopy("extended");
    expect(await native(genesis.t + 1)).toBe(original);
    await verify(binding, recovery);
    for (const { name, args, cursor, rows } of pages) {
      const later = await bus.run(name, args, { cursor });
      expect(later.rows).toEqual(rows);
      expect(later.t).toBe(genesis.t + 1);
      expect(later.currentHeadT).toBe(genesis.t + 2);
    }
    await fluree.openCopy("genesis");
    // The backup still serves the original anchor but predates the required recovery cut.
    await verify(binding);
    await expect(verify(binding, recovery)).rejects.toThrow("independently known recovery cut");
    await expect(verify(laterBinding)).rejects.toThrow("Cannot verify the serving binding");
    await write(entries.map((row) => new Message({ ...row, body: "peach" })));
    const current = await bus.run("history", { direction: "forward" });
    expect(current).toMatchObject({ ledger: genesis.ledger, t: genesis.t + 1, complete: true });
    expect(await native(current.t)).not.toBe(original);
    await verify(binding);
    await expect(verify(binding, recovery)).rejects.toThrow("independently known recovery cut");
    await expect(verify(laterBinding)).rejects.toThrow("Cannot verify the serving binding");
    expect(ids(current.rows)).toEqual(ids(entries));
    expect(current.rows.map((row: Json) => row.body)).toEqual(["peach", "peach", "peach"]);
    for (const { name, args, cursor } of pages) {
      expect(await bus.refused("bus_run_query", { name, args, cursor })).toContain(
        "ledger was replaced"
      );
    }
  }, 30_000);

  test("whole-row budgets refuse an oversized middle row without consuming the cursor", async () => {
    const config = await freshLedger("native-budget-pages");
    const bus = await startBus(flureeStore(config));
    const narrow = message({ from: "budget-match", to: ["*"], body: "x".repeat(27_000) });
    // 39,000 bytes, split between body and subject, each within the searchable-text limit.
    const huge = message({
      from: "budget-match",
      to: ["*"],
      body: "€".repeat(6_500),
      subject: "€".repeat(6_500),
    });
    const last = message({ from: "budget-match", to: ["*"], body: "last" });
    await bus.append(narrow, huge, last);
    const { ledger, headT: t } = await bus.ok("bus_queries");
    const args = { ids: [narrow.id, huge.id, last.id] };
    const options = { ledger, t, maxPageBytes: 32_768 };
    const first = await bus.run("messages", args, options);
    expect(ids(first.rows)).toEqual([narrow.id]);
    expect(first.next).toBeDefined();
    const continuation = { name: "messages", args, ...options, cursor: first.next };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await bus.refused("bus_run_query", continuation)).toContain("alone exceeds");
    }
    expect(
      await bus.refused("bus_run_query", {
        ...continuation,
        args: { ids: [narrow.id, last.id, huge.id] },
      })
    ).toContain("different args");
  });

  test("appends between pages and during input resolution leave the snapshot unchanged", async () => {
    const config = await freshLedger("snapshot");
    const late = message({ from: "claude/a", to: ["*"], body: "written mid-resolution" });
    // A gateway that, once armed, appends before its next query, as a concurrent writer would.
    let armed = false;
    const store = flureeStore(config);
    const decorated = Layer.effect(
      QueryGateway,
      Effect.gen(function* () {
        const inner = yield* QueryGateway;
        const ledger = yield* Ledger;
        return QueryGateway.of({
          ...inner,
          jsonld: (t, body, ...options) =>
            Effect.suspend(() => {
              if (!armed) return inner.jsonld(t, body, ...options);
              armed = false;
              return Effect.andThen(
                Effect.orDie(ledger.append(late)),
                inner.jsonld(t, body, ...options)
              );
            }),
        });
      })
    ).pipe(Layer.provide(store));
    const bus = await startBus(Layer.merge(store, decorated));
    const seed = Array.from({ length: 5 }, (_, i) =>
      message({ from: "claude/a", to: ["*"], body: `s${i}` })
    );
    await bus.append(...seed);
    const first = await bus.run("history", { limit: 2 });
    await bus.append(message({ from: "claude/a", to: ["*"], body: "between pages" }));
    const rest = [first];
    while (rest.at(-1)?.next !== undefined) {
      rest.push(await bus.run("history", { limit: 2 }, { cursor: rest.at(-1)?.next }));
    }
    expect(ids(rowsOf(rest))).toEqual(ids(seed));
    expect(rest.at(-1)).toMatchObject({ t: first.t, currentHeadT: first.t + 1, complete: true });

    // The pin comes before any input is resolved: an id written meanwhile is not found.
    armed = true;
    const resolved = await bus.run("messages", { ids: [seed[0]?.id, late.id] });
    expect(armed).toBe(false);
    expect(ids(resolved.rows)).toEqual([seed[0]?.id]);
    expect(resolved).toMatchObject({ notFound: [late.id], currentHeadT: resolved.t + 1 });
  });

  test("a ledger replaced while a query runs fails the call instead of answering from it", async () => {
    const config = await freshLedger("replaced");
    // Once armed, the gateway drops the ledger and recreates it under the same alias right after
    // its next query returns, as an operator's replacement would, before the closing pin.
    let armed = false;
    const replace = async () => {
      const drop = await flureeFetch("/v1/fluree/drop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ledger: config.ledger.replace(/:main$/, ""), hard: true }),
      });
      const create = await flureeFetch("/v1/fluree/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ledger: config.ledger }),
      });
      if (!drop.ok || !create.ok) throw new Error("replacing the ledger failed");
      await insertRaw(config, {
        "@id": "urn:agent-bus:message:other",
        "https://rawr.ai/ns/agent-bus#id": "other",
      });
    };
    const after = <A, E, R>(query: Effect.Effect<A, E, R>) =>
      Effect.tap(query, () => {
        if (!armed) return Effect.void;
        armed = false;
        return Effect.promise(replace);
      });
    const store = flureeStore(config);
    const decorated = Layer.effect(
      QueryGateway,
      Effect.map(QueryGateway, (inner) =>
        QueryGateway.of({
          ...inner,
          jsonld: (t, body, ...options) => after(inner.jsonld(t, body, ...options)),
          sparql: (t, text) => after(inner.sparql(t, text)),
        })
      )
    ).pipe(Layer.provide(store));
    const bus = await startBus(Layer.merge(store, decorated));
    await bus.append(message({ from: "claude/a", to: ["*"], body: "before" }));
    const replaced = "The ledger was replaced while the query ran; run it again.";
    armed = true;
    expect(await bus.refused("bus_run_query", { name: "history", args: {} })).toBe(replaced);
    expect(armed).toBe(false);
    armed = true;
    expect(await bus.refused("bus_query", { query: "SELECT ?id WHERE { ?m bus:id ?id }" })).toBe(
      replaced
    );
    expect(armed).toBe(false);
  });

  test("cursors are bound to their operation, args, page size, snapshot and ledger", async () => {
    const config = await freshLedger("cursor");
    const bus = await startBus(flureeStore(config));
    await bus.append(
      ...Array.from({ length: 4 }, (_, i) =>
        message({ from: "claude/a", to: ["*"], body: `c${i}` })
      )
    );
    const first = await bus.run("history", { limit: 2 });
    const cursor = first.next as string;
    const head = first.t;
    const reject = (name: string, args: Json, extra: Json) =>
      bus.refused("bus_run_query", { name, args, ...extra });
    expect(await reject("search", { text: "c", limit: 2 }, { cursor })).toBe(
      "The cursor belongs to history, not search."
    );
    expect(await reject("history", { limit: 2, direction: "backward" }, { cursor })).toBe(
      "The cursor was issued for different args; resend the same args."
    );
    expect(await reject("history", { limit: 3 }, { cursor })).toBe(
      "The cursor was issued for page size 2, not 3."
    );
    expect(await reject("history", { limit: 2 }, { cursor, t: head - 1 })).toBe(
      `t=${head - 1} differs from the cursor's t=${head}.`
    );
    expect(await reject("history", { limit: 2 }, { t: 0 })).toBe(
      `t must be a commit from 1 to ${head}.`
    );
    expect(await reject("history", { limit: 2 }, { t: head + 1 })).toBe(
      `t must be a commit from 1 to ${head}.`
    );
    const decoded = JSON.parse(Buffer.from(cursor.slice(4), "base64url").toString());
    const forge = (value: unknown) =>
      `bq1.${Buffer.from(JSON.stringify(value)).toString("base64url")}`;
    expect(await reject("history", { limit: 2 }, { cursor: forge({ ...decoded, extra: 1 }) })).toBe(
      "The cursor is not one this bus issued."
    );
    expect(await reject("history", { limit: 2 }, { cursor: "bq1.%%%" })).toBe(
      "The cursor is not one this bus issued."
    );
    expect(await reject("history", { limit: 2 }, { cursor: forge({ ...decoded, cv: 0 }) })).toBe(
      `The cursor is from catalogue version 0. This bus runs version ${CATALOGUE_VERSION}. Start again without the cursor. Reuse t=${head} only in the original history.`
    );
    expect(
      await reject("history", { limit: 2 }, { cursor: forge({ ...decoded, t: head + 5 }) })
    ).toBe(`The cursor's t=${head + 5} is ahead of the ledger (t=${head}).`);
    expect(await reject("director-dm-volume", {}, { cursor })).toContain("Invalid args");

    // The same alias, replaced: the old cursor names another incarnation.
    await bus.dispose();
    const dropped = await flureeFetch("/v1/fluree/drop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ledger: config.ledger.replace(/:main$/, ""), hard: true }),
    });
    expect(dropped.ok).toBe(true);
    const replaced = await startBus(flureeStore(config));
    await replaced.append(
      ...Array.from({ length: 4 }, (_, i) =>
        message({ from: "claude/a", to: ["*"], body: `r${i}` })
      )
    );
    expect(
      await replaced.refused("bus_run_query", { name: "history", args: { limit: 2 }, cursor })
    ).toBe("The ledger was replaced since this cursor was issued; start the traversal again.");
  });

  test("pages fit the byte limit by whole rows, resume after the last emitted row, and fail on one oversized row", async () => {
    const config = await freshLedger("bytes");
    const bus = await startBus(flureeStore(config));
    // 39,000 UTF-8 bytes in 13,000 characters, split between body and subject (each within the
    // searchable-text limit): two such rows exceed 65,536 bytes, though not 65,536 characters,
    // so a page holds one of them only when the limit counts bytes.
    const big = (tag: string) =>
      message({
        from: "claude/a",
        to: ["*"],
        body: `${tag}${"€".repeat(6_500)}`,
        subject: "€".repeat(6_500),
      });
    // damaged, valid (fits), damaged, valid (too big to share the page), valid
    const before = await damaged(config);
    const fits = big("a");
    await bus.append(fits);
    const between = await damaged(config);
    const crowded = big("b");
    const last = big("c");
    await bus.append(crowded, last);
    const pageIds = (pages: ReadonlyArray<Json>) => pages.map((page) => ids(page.rows));
    const counts = (pages: ReadonlyArray<Json>) =>
      pages.map((page) => [page.damaged, page.damagedTotal, page.exhausted]);
    const fitsTheLimit = (pages: ReadonlyArray<Json>) => {
      for (const page of pages) {
        expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(65_536);
      }
    };

    // Forward: only the damage before the last emitted row is consumed, and each page resumes
    // right after that row, so every entry appears once, in order.
    const forward = await bus.all("history", { limit: 10 });
    expect(pageIds(forward)).toEqual([[fits.id], [crowded.id], [last.id]]);
    expect(counts(forward)).toEqual([
      [1, 1, false],
      [1, 2, false],
      [0, 2, true],
    ]);
    expect(forward.at(-1)).toMatchObject({ complete: false });
    fitsTheLimit(forward);

    // Backward: the entry damaged between crowded and fits lies after the second page's last
    // emitted row, so that page neither counts nor skips it; the third page counts it.
    const backward = await bus.all("history", { limit: 10, direction: "backward" });
    expect(pageIds(backward)).toEqual([[last.id], [crowded.id], [fits.id]]);
    expect(counts(backward)).toEqual([
      [0, 0, false],
      [0, 0, false],
      [2, 2, true],
    ]);
    expect(backward.at(-1)).toMatchObject({ complete: false });
    fitsTheLimit(backward);

    // Offset paging consumes the same prefix: the ids after the last emitted row are asked again.
    const lookup = { ids: [before, fits.id, between, crowded.id] };
    const byId = await bus.run("messages", lookup);
    expect(ids(byId.rows)).toEqual([fits.id]);
    expect(byId).toMatchObject({ damaged: 1, damagedTotal: 1, exhausted: false });
    const rest = await bus.run("messages", lookup, { cursor: byId.next });
    expect(ids(rest.rows)).toEqual([crowded.id]);
    expect(rest).toMatchObject({ damaged: 1, damagedTotal: 2, exhausted: true, complete: false });

    // One row too large alone fails by name, whether its body and subject are 65,536 ASCII bytes
    // or 65,532 UTF-8 bytes in 21,844 characters, each field within the searchable-text limit.
    const huge = message({
      from: "claude/a",
      to: ["*"],
      body: "x".repeat(32_768),
      subject: "y".repeat(32_768),
    });
    const wide = message({
      from: "claude/a",
      to: ["*"],
      body: "€".repeat(10_922),
      subject: "€".repeat(10_922),
    });
    await bus.append(huge, wide);
    for (const entry of [huge, wide]) {
      expect(
        await bus.refused("bus_run_query", { name: "messages", args: { ids: [entry.id] } })
      ).toMatch(
        new RegExp(`^The entry ${entry.id} \\(t=\\d+\\) alone exceeds the 65536-byte result limit`)
      );
    }
    // The presets keep their historical contract: no byte cap.
    const preset = await bus.ok("bus_history", { limit: 2 });
    expect(preset.messages.map((m: Json) => m.id)).toEqual([huge.id, wide.id]);
  });

  test("a byte cut between entries sharing one commit resumes at the next id, in both directions", async () => {
    const config = await freshLedger("bytes-tie");
    const bus = await startBus(flureeStore(config));
    // Raw legacy fixture: two 39,000-byte entries in one commit, out of id order. The UTF-8 text
    // exceeds today's writer admission but is safe for the provider index and must stay readable.
    const tie = ["tie-b", "tie-a"].map((name) =>
      message({ from: "claude/a", to: ["*"], body: "€".repeat(13_000), id: name })
    );
    await insertRaw(config, {
      "@context": toNode(tie[0] as Message, "")["@context"],
      "@graph": tie.map((m) => {
        const { "@context": _, ...node } = toNode(m, encodeJson(m));
        return node;
      }),
    });
    await bus.append(message({ from: "claude/a", to: ["*"], body: "after", id: "tie-c" }));
    const forward = await bus.all("history", { limit: 10 });
    expect(forward.map((page) => ids(page.rows))).toEqual([["tie-a"], ["tie-b", "tie-c"]]);
    const [first, second] = rowsOf(forward);
    expect(first?.t).toBe(second?.t);
    const backward = await bus.all("history", { limit: 10, direction: "backward" });
    expect(backward.map((page) => ids(page.rows))).toEqual([["tie-c", "tie-b"], ["tie-a"]]);
    for (const page of [...forward, ...backward]) {
      expect(page).toMatchObject({ damaged: 0, damagedTotal: 0 });
    }
    expect(backward.at(-1)).toMatchObject({ exhausted: true, complete: true });
  });
});

describe("presets", () => {
  test("bus_history is the newest window or ranked text, shown newest last", async () => {
    const bus = await startBus(flureeStore(await freshLedger("presets")));
    await bus.append(
      message({ from: "claude/a", to: ["codex/b"], body: "the ledger adapter is ready" }),
      message({ from: "codex/b", to: ["claude/c"], subject: "ledger", body: "noted" }),
      message({ from: "claude/c", to: ["*"], body: "lunch?" })
    );
    const bodies = async (args: Json) =>
      (await bus.ok("bus_history", args)).messages.map((m: Json) => m.body);
    expect(await bodies({ limit: 10 })).toEqual(["the ledger adapter is ready", "noted", "lunch?"]);
    expect(await bodies({ limit: 2 })).toEqual(["noted", "lunch?"]);
    expect(await bodies({ limit: 1 })).toEqual(["lunch?"]);
    expect(await bodies({ participant: "claude/c", limit: 10 })).toEqual(["noted", "lunch?"]);
    let ranked = await bodies({ query: "ledger", limit: 10 });
    for (let attempt = 0; attempt < 50 && ranked.length < 2; attempt++) {
      await Bun.sleep(100);
      ranked = await bodies({ query: "ledger", limit: 10 });
    }
    expect(ranked).toEqual(["the ledger adapter is ready", "noted"]);
    expect(await bodies({ query: "ledger", participant: "claude/a", limit: 10 })).toEqual([
      "the ledger adapter is ready",
    ]);
  });
});

describe("raw SPARQL", () => {
  test("every predicate toNode writes is readable by raw SPARQL or explicitly excluded", () => {
    // Every optional field set, so each conditional predicate is written.
    const origin = new Origin({ host: "h", cwd: "/c", repo: "/r", branch: "b" });
    const written = [
      new Message({
        id: "m",
        ts: "2026-11-01T00:00:00.000Z",
        from: "claude/a",
        to: ["#t"],
        kind: "message",
        subject: "s",
        body: "b",
        replyTo: "r",
        issueRef: { namespace: "linear/workspace", id: "issue" },
        prRef: { namespace: "github/github.com/org/repo", id: "12" },
        origin,
      }),
      new Message({
        id: "p",
        ts: "2026-11-01T00:00:00.000Z",
        from: "claude/a",
        to: ["*"],
        kind: "presence",
        body: "joined",
        origin,
        presence: new Presence({
          runtime: "codex",
          status: "joined",
          topics: ["#t"],
          session: "s",
          takeover: "x",
          rejoinOf: "y",
          codexThreadId: "s",
          note: "n",
        }),
      }),
    ].flatMap((entry) =>
      Object.keys(toNode(entry, "{}")).flatMap((key) =>
        key === "@type" ? ["rdf:type"] : key.startsWith("bus:") ? [key] : []
      )
    );
    const excluded = ["bus:json", "bus:workKey"];
    const unlisted = [...new Set(written)].filter(
      (predicate) => !READABLE_PREDICATES.includes(predicate) && !excluded.includes(predicate)
    );
    expect(unlisted).toEqual([]);
    // And the list names nothing the bus does not write, except f:t, a commit read through RDF-star.
    const stale = READABLE_PREDICATES.filter(
      (predicate) => predicate !== "f:t" && !written.includes(predicate)
    );
    expect(stale).toEqual([]);
    expect(excluded.filter((predicate) => READABLE_PREDICATES.includes(predicate))).toEqual([]);
  });

  const forbidden = [
    ["INSERT DATA { <urn:x> <urn:p> 1 }", "Only SELECT queries are allowed."],
    ["DELETE WHERE { ?s ?p ?o }", "Only SELECT queries are allowed."],
    ["SELECT * WHERE {", "Not valid SPARQL"],
    ["ASK { ?s ?p ?o }", "Only SELECT queries are allowed."],
    ["CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }", "Only SELECT queries are allowed."],
    ["SELECT * FROM <urn:other> WHERE { ?s ?p ?o }", "FROM and FROM NAMED is not allowed"],
    ["SELECT * FROM NAMED <urn:other> WHERE { ?s ?p ?o }", "FROM and FROM NAMED is not allowed"],
    ["SELECT * WHERE { GRAPH <urn:other> { ?s ?p ?o } }", "GRAPH is not allowed"],
    ["SELECT * WHERE { SERVICE <urn:other> { ?s ?p ?o } }", "SERVICE is not allowed"],
    ["SELECT * WHERE { SERVICE SILENT <urn:other> { ?s ?p ?o } }", "SERVICE is not allowed"],
    ["SELECT * WHERE { { SELECT * WHERE { GRAPH ?g { ?s ?p ?o } } } }", "GRAPH is not allowed"],
  ] as const;

  test("reads bindings at one t, with a row sentinel, caller limits, byte cuts and no Fluree text", async () => {
    const config = await freshLedger("raw");
    const bus = await startBus(flureeStore(config));
    const seed = Array.from({ length: 80 }, (_, i) =>
      message({ from: "claude/a", to: ["codex/b", "#raw"], body: `entry ${i} ${"y".repeat(800)}` })
    );
    await bus.append(...seed);
    const counted = await bus.ok("bus_query", {
      query: "SELECT (COUNT(?m) AS ?n) WHERE { ?m a bus:Message } # PRAGMA ignored",
    });
    expect(counted).toMatchObject({
      name: "sparql",
      unit: "binding",
      rows: [{ "?n": 80 }],
      complete: true,
    });
    const commits = await bus.ok("bus_query", {
      query: "SELECT ?id ?t WHERE { << ?m bus:id ?id >> f:t ?t } ORDER BY ?t LIMIT 2",
    });
    expect(commits.rows.map((row: Json) => row["?id"])).toEqual(seed.slice(0, 2).map((m) => m.id));
    expect(commits).toMatchObject({ complete: true, limitReached: true });
    const wide = await bus.ok("bus_query", {
      query: "SELECT ?m WHERE { ?m a bus:Message ; bus:to ?to . ?n a bus:Message }",
    });
    expect(wide).toMatchObject({ complete: false, cut: "rows" });
    expect(wide.rows.length).toBe(500);
    const bulky = await bus.ok("bus_query", {
      query: "SELECT ?body WHERE { ?m bus:body ?body } LIMIT 200",
    });
    expect(bulky).toMatchObject({ complete: false, cut: "bytes" });
    expect(bulky.rows.length).toBeGreaterThan(0);
    const pinned = await bus.ok("bus_query", {
      query: "SELECT (COUNT(?m) AS ?n) WHERE { ?m a bus:Message }",
      t: counted.t - 10,
    });
    expect(pinned).toMatchObject({ t: counted.t - 10, rows: [{ "?n": 70 }] });

    for (const [query, reason] of forbidden) {
      expect(await bus.refused("bus_query", { query })).toContain(reason);
    }
    expect(
      await bus.refused("bus_query", {
        query: "SELECT ?x WHERE { BIND(<urn:no-such-fn>(1) AS ?x) }",
      })
    ).toMatch(/^Fluree request failed \(HTTP \d+\)\.$/);
    expect(
      await bus.refused("bus_query", { query: "SELECT ?s WHERE { ?s bus:id ?o }", t: 0 })
    ).toBe(`t must be a commit from 1 to ${counted.t}.`);

    // Within the searchable-text limit, a body of quotes doubles when JSON-escaped.
    const oversized = message({ from: "claude/a", to: ["*"], body: '"'.repeat(32_768) });
    await bus.append(oversized);
    const at = counted.t + 1;
    expect(
      await bus.refused("bus_query", {
        query: `SELECT ?body WHERE { ?m bus:id "${oversized.id}" ; bus:body ?body }`,
      })
    ).toBe(
      `The first binding (row 1) at t=${at} alone exceeds the result byte limit; select fewer or shorter values.`
    );
  });

  test("raw queries read only the projected predicates, so session claims stay off every query surface", async () => {
    const config = await freshLedger("raw-allowlist");
    const bus = await startBus(flureeStore(config));
    const claim = "session-claim-0f3c";
    await bus.append(
      presence("claude/a", "joined", { session: claim }),
      message({ from: "claude/a", to: ["codex/b"], body: "hello" })
    );
    const json =
      "bus:json is not readable through bus_query; use bus_run_query for decoded entries and damage counts.";
    const variable =
      "A variable predicate is not allowed: name each predicate (bus_queries lists them).";
    const negated =
      "Negated property sets are not allowed: name each predicate (bus_queries lists them).";
    const shapes = [
      ["SELECT * WHERE { ?s ?p ?o }", variable],
      ["SELECT ?j WHERE { ?m bus:json ?j }", json],
      ["SELECT ?j WHERE { ?m <https://rawr.ai/ns/agent-bus#json> ?j }", json],
      ["PREFIX x: <https://rawr.ai/ns/agent-bus#> SELECT ?j WHERE { ?m x:json ?j }", json],
      ["BASE <https://rawr.ai/ns/agent-bus> SELECT ?j WHERE { ?m <#json> ?j }", json],
      ["BASE <https://rawr.ai/ns/> SELECT ?j WHERE { ?m <agent-bus#json> ?j }", json],
      ["SELECT ?j WHERE { ?m bus:replyTo+/bus:json ?j }", json],
      ["SELECT ?j WHERE { ?j ^bus:json ?m }", json],
      ["SELECT ?j WHERE { ?m bus:id|bus:json ?j }", json],
      ["SELECT ?j WHERE { ?m !bus:id ?j }", negated],
      ["SELECT ?j WHERE { ?m !(bus:id|^bus:ts) ?j }", negated],
      ["SELECT ?j WHERE { { SELECT ?j WHERE { ?m bus:json ?j } } }", json],
      ["SELECT ?m WHERE { ?m bus:id ?id OPTIONAL { ?m bus:json ?j } }", json],
      ["SELECT ?m WHERE { ?m bus:id ?id MINUS { ?m bus:json ?j } }", json],
      ["SELECT ?m WHERE { ?m bus:id ?id FILTER EXISTS { ?m ?p ?j } }", variable],
      ["SELECT ?m WHERE { ?m bus:id ?id FILTER NOT EXISTS { ?m bus:json ?j } }", json],
      ["SELECT ?t WHERE { << ?m bus:json ?j >> f:t ?t }", json],
      ["SELECT ?t WHERE { << ?m ?p ?j >> f:t ?t }", variable],
      ["SELECT ?m WHERE { VALUES ?p { bus:json } ?m ?p ?j }", json],
      ["SELECT ?q WHERE { ?m a bus:Message . BIND(TRIPLE(?m, bus:json, ?j) AS ?q) }", json],
      ["SELECT ?m WHERE { ?m bus:id ?id FILTER(isIRI(bus:json)) }", json],
      ["SELECT ?o WHERE { VALUES ?o { <https://rawr.ai/ns/agent-bus#json> } }", json],
      [
        "SELECT ?m WHERE { ?m bus:id ?id FILTER(?id != bus:session) }",
        "<https://rawr.ai/ns/agent-bus#session> is not readable through bus_query",
      ],
      [
        "SELECT ?m WHERE { ?m bus:id ?id ; <urn:example:session> ?s }",
        "<urn:example:session> is not readable through bus_query",
      ],
    ] as const;
    for (const [query, reason] of shapes) {
      expect([query, await bus.refused("bus_query", { query })]).toEqual([
        query,
        expect.stringContaining(reason),
      ]);
    }
    // The entry classes are bus: terms a query may name.
    const typed = await bus.ok("bus_query", {
      query: "SELECT ?m WHERE { VALUES ?c { bus:Message bus:Presence } ?m a ?c }",
    });
    expect(typed.rows.length).toBeGreaterThan(0);
    // Every readable predicate, read whole: the claim is in bus:json alone, so it never appears.
    const listing = await bus.ok("bus_queries");
    const named = (listing.raw.predicates as Array<string>).filter((name) => name !== "f:t");
    const everything = await bus.ok("bus_query", {
      query: `SELECT ?s ?o WHERE { ?s ${named.join("|")} ?o }`,
    });
    expect(everything.complete).toBe(true);
    expect(everything.rows.length).toBeGreaterThan(10);
    expect(JSON.stringify(everything)).not.toContain(claim);
    // The saved operations project too (rule 13).
    for (const [name, args] of [
      ["history", { kinds: ["message", "presence"] }],
      ["peers", { includeLeft: true }],
      ["search", { text: "hello" }],
    ] as const) {
      expect(JSON.stringify(await bus.run(name, args))).not.toContain(claim);
    }
  });

  test("the server's own route refuses or empties what the parser refuses, without moving head", async () => {
    const config = await freshLedger("raw-bypass");
    const bus = await startBus(flureeStore(config));
    await bus.append(message({ from: "claude/a", to: ["*"], body: "seed" }));
    const head = (await bus.ok("bus_query", { query: "SELECT ?s WHERE { ?s bus:id ?id }" })).t;
    const send = (query: string, type = "application/sparql-query") =>
      flureeFetch(`/v1/fluree/query/${encodeURIComponent(`${config.ledger}@t:${head}`)}`, {
        method: "POST",
        headers: { "content-type": type, accept: "application/vnd.fluree.agent+json" },
        body: query,
      });
    const bypass = [
      'PREFIX bus: <https://rawr.ai/ns/agent-bus#> INSERT DATA { <urn:x> bus:body "x" }',
      "SELECT * FROM <other:main> WHERE { ?s ?p ?o }",
      "SELECT * FROM NAMED <other:main> WHERE { ?s ?p ?o }",
      "SELECT * WHERE { SERVICE <fluree:ledger:other:main> { ?s ?p ?o } }",
    ];
    for (const query of bypass) expect((await send(query)).status).toBe(400);
    expect((await send(bypass[0] as string, "application/sparql-update")).status).toBe(400);
    for (const query of [
      "SELECT * WHERE { SERVICE SILENT <fluree:ledger:other:main> { ?s ?p ?o } }",
      "SELECT * WHERE { GRAPH <other:main> { ?s ?p ?o } }",
    ]) {
      const response = await send(query);
      expect(response.status).toBe(200);
      expect(((await response.json()) as Json).rows).toEqual([]);
    }
    const after = await bus.ok("bus_queries");
    expect(after.headT).toBe(head);
  });
});

describe("transport bounds", () => {
  const DEADLINE = "The query did not finish within 10 seconds; narrow it.";
  const RAW = "SELECT ?id WHERE { ?m bus:id ?id }";
  const RAW_BODY = "SELECT ?body WHERE { ?m bus:body ?body }";

  test("a restore below the selected transaction invalidates a raw SELECT", async () => {
    const read = (t: number) => {
      let head = 4;
      const store = QueryGateway.of({
        pin: Effect.sync(() => ({ head, incarnation: "same-first-commit" })),
        inspect: () => Effect.die("single SELECT has no continuation"),
        jsonld: () => Effect.die("unexpected query"),
        sparql: (selected) =>
          Effect.sync(() => {
            head = 2;
            return { t: selected, columns: {}, rows: [], truncated: false };
          }),
      });
      return Effect.runPromise(runSparql(RAW, t).pipe(Effect.provideService(QueryGateway, store)));
    };
    await expect(read(1.5)).rejects.toThrow("t must be a commit");
    await expect(read(3)).rejects.toThrow("ledger was replaced");
    expect(await read(2)).toMatchObject({ t: 2, complete: true });
  });

  for (const grant of ["never", "near-deadline"] as const) {
    test(`join orientation respects one deadline with permit ${grant}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "agent-bus-orientation-pool-"));
      dirs.push(dir);
      let entered = 0;
      let allowReads = false;
      const release: Array<() => void> = [];
      const full = Promise.withResolvers<void>();
      const admitted = Promise.withResolvers<void>();
      const joinWaiting = Promise.withResolvers<void>();
      const readWaiting = Promise.withResolvers<void>();
      const deadlines = [joinWaiting, readWaiting];
      const stalled = QueryGateway.of({
        ...ledgerReads(
          Effect.suspend(() => {
            if (allowReads) return Effect.succeed({ head: 1, incarnation: "jsonl" });
            return Effect.callback<{ head: number; incarnation: string }>((resume) => {
              entered += 1;
              release.push(() => resume(Effect.succeed({ head: 1, incarnation: "jsonl" })));
              if (entered === 4) full.resolve();
              if (entered === 5) admitted.resolve();
            });
          })
        ),
        jsonld: () => Effect.succeed([]),
        sparql: () => Effect.die("unexpected query"),
      });
      const source = layerJsonl(join(dir, "ledger.jsonl")).pipe(Layer.provide(platform));
      const store = Layer.effectContext(
        Effect.map(Ledger, (ledger) =>
          Context.make(Ledger, ledger).pipe(Context.add(QueryGateway, stalled))
        )
      ).pipe(Layer.provide(source));
      const bus = await startBus(store, {
        testClock: true,
        onSleep: (milliseconds) => {
          if (milliseconds === 20_000) deadlines.shift()?.resolve();
        },
      });
      const blocker = await bus.connect();
      const abort = new AbortController();
      const held = Array.from({ length: 4 }, () =>
        blocker
          .callTool({ name: "bus_queries", arguments: {} }, undefined, { signal: abort.signal })
          .catch(() => undefined)
      );
      try {
        await full.promise;
        const joining = bus.call("bus_join", {
          address: "pool-waiter",
          runtime: "other",
          session: "pool-session",
          cwd: "/workspace",
          orient: true,
        });
        await joinWaiting.promise;
        const scope = { cwd: "/workspace", directory: "project", concern: "two" };
        const reading = grant === "never" ? bus.call("bus_orient", { ...scope, t: 1 }) : undefined;
        if (reading !== undefined) await readWaiting.promise;
        if (grant === "near-deadline") {
          await bus.adjust("19 seconds");
          release[0]?.();
          await admitted.promise;
          await bus.adjust("1 seconds");
        } else await bus.adjust("20 seconds");
        const joined = await joining;
        expect(joined.isError).not.toBe(true);
        expect(joined.structuredContent).toMatchObject({
          address: "pool-waiter",
          orientation: {
            status: "UNAVAILABLE",
            reason: "FAULT",
            section: "query",
            recovery: { tool: "bus_orient" },
          },
        });
        if (reading !== undefined) {
          expect((await reading).structuredContent).toEqual({
            status: "UNAVAILABLE",
            reason: "FAULT",
            section: "query",
            message: "Orientation did not finish within its deadline.",
            recovery: { tool: "bus_orient", input: scope },
          });
        }
        expect(entered).toBe(grant === "never" ? 4 : 5);
        const presence = await bus.runtime.runPromise(
          Effect.flatMap(Ledger, (ledger) =>
            Effect.map(ledger.presenceAt(), (read) => read.entries)
          )
        );
        expect(presence.filter(({ from }) => from === "pool-waiter")).toHaveLength(1);
        const cursor = (joined.structuredContent as { cursor: number }).cursor;
        const head = await bus.runtime.runPromise(Effect.flatMap(Ledger, (ledger) => ledger.end));
        allowReads = true;
        for (const finish of release) finish();
        abort.abort();
        await Promise.allSettled(held);
        const retry = await bus.ok("bus_orient", { cwd: "/workspace" });
        expect(retry.status).toBe("COMPLETE");
        expect(await bus.runtime.runPromise(Effect.flatMap(Ledger, (ledger) => ledger.end))).toBe(
          head
        );
        expect(await bus.runtime.runPromise(mailboxPosition("pool-waiter"))).toMatchObject({
          _tag: "Some",
          value: cursor,
        });
      } finally {
        for (const finish of release) finish();
        abort.abort();
        await Promise.allSettled(held);
        await blocker.close();
      }
    }, 30_000);
  }

  /** A bus whose Fluree requests cross a controlled boundary, with one entry written. */
  const throughBoundary = async (
    name: string,
    options: {
      readonly testClock?: boolean;
      readonly onSleep?: (milliseconds: number) => void;
    } = {}
  ) => {
    const config = await freshLedger(name);
    const edge = boundary(config.url);
    disposers.push(async () => edge.stop());
    const bus = await startBus(flureeStore({ ...config, url: edge.url }), options);
    await bus.append(message({ from: "claude/a", to: ["*"], body: "seed" }));
    const history = () => bus.call("bus_run_query", { name: "history", args: { limit: 5 } });
    const raw = () => bus.call("bus_query", { query: RAW });
    /** The error text of a call that must fail. */
    const failure = async (pending: Promise<CallToolResult>) => {
      const result = await pending;
      expect(result.isError).toBe(true);
      return bus.text(result);
    };
    /** Holds `n` queries at once, which only a pool with `n` free permits allows, then lets the deadline end them. */
    const poolHolds = async (n: number) => {
      const held = Array.from({ length: n }, () => edge.next(stallBeforeHeaders));
      const calls = Array.from({ length: n }, history);
      await Promise.all(held);
      await bus.adjust("10 seconds");
      for (const call of calls) expect(await failure(call)).toBe(DEADLINE);
    };
    return { bus, config, edge, history, raw, failure, poolHolds };
  };

  test("a larger ceiling spends one fetch on the latest 200 messages or serves the ordinary page", async () => {
    const { bus, config, edge } = await throughBoundary("history-window");
    const entries = Array.from({ length: 200 }, (_, i) =>
      message({
        id: `window-${String(i).padStart(3, "0")}`,
        from: "claude/a",
        to: ["*"],
        body: "€".repeat(341),
      })
    );
    await insertRaw(
      config,
      entries.map((entry) => toNode(entry, encodeJson(entry)))
    );
    const args = { direction: "backward", limit: 200 };
    const ordinary = await bus.all("history", args);
    const first = ordinary[0];
    if (first === undefined) throw new Error("Expected an ordinary history page.");
    expect(ordinary.length).toBeGreaterThan(2);
    const read = async (maxPageBytes: number) => {
      const before = edge.passed();
      const page = await bus.run("history", args, { maxPageBytes });
      expect(edge.passed() - before).toBe(1);
      return page;
    };
    const window = await read(524_288);
    expect(window.rows).toEqual(rowsOf(ordinary).slice(0, 200));
    expect(ids(window.rows)).toEqual(entries.map((entry) => entry.id).reverse());
    expect(window).toMatchObject({
      t: first.t,
      exhausted: false,
      complete: false,
      damagedTotal: 0,
    });
    const size = Buffer.byteLength(JSON.stringify(window));
    expect(size).toBeGreaterThan(2 * 65_536);
    expect(size).toBeLessThanOrEqual(524_288);
    expect(await read(size)).toEqual(window);
    expect(await read(size - 1)).toEqual(first);
    expect(await read(65_536)).toEqual(first);
    expect(
      await bus.refused("bus_run_query", {
        name: "history",
        args,
        cursor: window.next,
        maxPageBytes: 524_288,
      })
    ).toContain("maxPageBytes");
    const older = await bus.run("history", args, { cursor: window.next });
    expect(older).toMatchObject({
      t: window.t,
      exhausted: true,
      complete: true,
      rows: [{ body: "seed" }],
    });
  });

  test("only an unpinned first backward message history accepts more than 64 KiB", async () => {
    const { bus, edge } = await throughBoundary("history-scope");
    const args = { direction: "backward", kinds: ["message"] };
    const query = { name: "history", args, maxPageBytes: 65_537 };
    const { ledger, t } = await bus.ok("bus_run_query", query);
    const before = edge.passed();
    for (const change of [
      { name: "peers", args: {} },
      { name: "search", args: { text: "seed" } },
      { ledger },
      { t },
      { maxPageBytes: 524_289 },
      { args: {} },
      ...[
        { direction: "forward" },
        { kinds: ["message", "presence"] },
        { participants: ["claude/a"] },
        { fromTs: "2026-01-01T00:00:00Z" },
        { toTs: "2027-01-01T00:00:00Z" },
        { issueRef: { namespace: "linear/workspace", id: "one" } },
        { prRef: { namespace: "github/team/project", id: "two" } },
      ].map((filter) => ({ args: { ...args, ...filter } })),
    ]) {
      expect(await bus.refused("bus_run_query", { ...query, ...change })).toContain("maxPageBytes");
    }
    expect(edge.passed()).toBe(before);
  });

  test("a wide history needs exhaustion or enough readable rows and a usable continuation", async () => {
    const { bus, edge } = await throughBoundary("history-fallback");
    const args = { direction: "backward", limit: 4 };
    const row = (id: string, body = "x".repeat(29_000)) => [
      1,
      id,
      encodeJson(message({ id, body, from: "claude/a", to: ["*"] })),
    ];
    const prefix = [row("e"), row("d"), row("c")];
    const damaged = [1, "b", null];
    const read = async (rows: unknown[], maxPageBytes = 65_536) => {
      const before = edge.passed();
      const held = edge.next(() => Response.json(rows));
      const page = await bus.run("history", args, { maxPageBytes });
      await held;
      expect(edge.passed()).toBe(before);
      return page;
    };
    // The damaged sentinel is outside the consumed window.
    const latest = await read([...prefix, row("bb"), damaged], 524_288);
    expect(latest).toMatchObject({ exhausted: false, complete: false, damagedTotal: 0 });
    expect(latest.rows).toHaveLength(4);
    const exhausted = await read([...prefix, damaged], 524_288);
    expect(ids(exhausted.rows)).toEqual(["e", "d", "c"]);
    expect(exhausted).toMatchObject({ exhausted: true, complete: false, damagedTotal: 1 });
    for (const last of [damaged, row("b".repeat(800))]) {
      const rows = [...prefix, last, row("a")];
      const ordinary = await read(rows);
      expect(ids(ordinary.rows)).toEqual(["e", "d"]);
      expect(ordinary).toMatchObject({ exhausted: false, damagedTotal: 0 });
      expect(await read(rows, 524_288)).toEqual(ordinary);
    }
    // A single large entry can fit a whole window, but cannot start a larger partial page.
    const huge = row("huge", '"'.repeat(32_768));
    expect(ids((await read([huge], 524_288)).rows)).toEqual(["huge"]);
    for (const maxPageBytes of [65_536, 80_000]) {
      const held = edge.next(() => Response.json([huge, ...prefix]));
      expect(await bus.refused("bus_run_query", { name: "history", args, maxPageBytes })).toContain(
        "The entry huge (t=1) alone exceeds the 65536-byte result limit"
      );
      await held;
    }
  });

  test("an exact lookup propagates a sanitized provider rejection instead of absence", async () => {
    const { bus, edge, failure } = await throughBoundary("exact-rejection");
    for (const [name, args] of [
      ["messages", { ids: ["bad-iri"] }],
      ["thread", { id: "bad-iri" }],
    ] as const) {
      const held = edge.next(() => new Response("private provider details", { status: 400 }));
      const call = bus.call("bus_run_query", { name, args });
      await held;
      expect(await failure(call)).toBe("Fluree request failed (HTTP 400).");
    }
  });

  test("a saved page refuses unverified entry times, including the next page's first row", async () => {
    const { bus, edge, failure } = await throughBoundary("entry-times");
    const { t } = await bus.run("history", {});
    const a = message({ from: "claude/a", to: ["*"], body: "first" });
    const b = message({ from: "claude/a", to: ["*"], body: "second" });
    const row = (n: number, m: Message) => [n, m.id, encodeJson(m)];
    for (const bad of [0, 1.5, t + 1]) {
      for (const [name, args, rows] of [
        ["history", { direction: "forward", limit: 1 }, [row(1, a), row(bad, b)]],
        ["messages", { ids: [a.id] }, [[a.id, ...row(bad, a)]]],
        ["thread", { id: a.id }, [[a.id, ...row(bad, a)]]],
        ["peers", {}, [row(bad, presence("claude/a", "joined"))]],
      ] as const) {
        const held = edge.next(() => Response.json(rows));
        const call = bus.call("bus_run_query", { name, args });
        expect(await failure(call)).toContain("Fluree returned an invalid response.");
        expect((await held).t).toBe(t);
      }
    }
    const held = edge.next(() => Response.json([row(1, a), row(t, b)]));
    const page = await bus.run("history", { direction: "forward", limit: 1 });
    expect((await held).t).toBe(t);
    expect(page.rows).toMatchObject([{ id: a.id, t: 1 }]);
    expect(page.next).toBeDefined();
  });

  test("a reversed page or repeated cursor boundary cannot change the selected entries", async () => {
    const { bus, edge, failure } = await throughBoundary("entry-order");
    const joined = presence("claude/order", "joined");
    const left = presence("claude/order", "left");
    await bus.append(joined);
    await bus.append(left);
    const { t } = await bus.run("history", {});
    const earlier = [t - 1, joined.id, encodeJson(joined)];
    const later = [t, left.id, encodeJson(left)];
    for (const [name, args, rows] of [
      ["peers", {}, [later, earlier]],
      ["history", { direction: "forward", limit: 1 }, [later, earlier]],
      ["history", { direction: "backward", limit: 1 }, [earlier, later]],
    ] as const) {
      const held = edge.next(() => Response.json(rows));
      expect(await failure(bus.call("bus_run_query", { name, args }))).toContain(
        "Fluree returned an invalid response."
      );
      expect((await held).t).toBe(t);
    }
    const args = { direction: "forward", kinds: ["presence"], limit: 1 } as const;
    const page = await bus.run("history", args);
    expect(page.next).toBeDefined();
    const repeated = edge.next(() => Response.json([earlier, later]));
    expect(
      await failure(bus.call("bus_run_query", { name: "history", args, cursor: page.next }))
    ).toContain("Fluree returned an invalid response.");
    expect((await repeated).t).toBe(t);
    expect((await bus.run("history", args, { cursor: page.next })).rows).toMatchObject([
      { id: left.id },
    ]);
  });

  test("a saved page requires one full commit on both sides of its result request", async () => {
    const { bus, edge, history, failure } = await throughBoundary("commit-evidence");
    const first = await bus.run("history", {});
    const a = "fluree:commit:sha256:" + "a".repeat(64);
    const b = "fluree:commit:sha256:" + "b".repeat(64);
    const answer = (t: number, ...commits: string[]) => ({
      schema: { "?commit": "uri" },
      t,
      rowCount: commits.length,
      hasMore: false,
      rows: commits.map((id) => ({ "?commit": id })),
    });
    const valid = answer(first.t, a);
    const known = edge.identityReads();
    const changed = edge.nextPin(() => Response.json({ id: "another-ledger" }));
    expect(
      await failure(
        bus.call("bus_run_query", { name: "history", t: first.t, ledger: first.ledger })
      )
    ).toContain("not the current incarnation");
    expect((await changed).t).toBe(1);
    expect(edge.identityReads()).toEqual({ ...known, genesis: known.genesis + 1 });

    // A metadata response has its own byte bound, including trailing whitespace.
    const cap = 32_768;
    const passed = edge.passed();
    const over = edge.nextMetadata(chunked(padded(valid, cap + 1), { open: true }));
    expect(await failure(history())).toContain("invalid response");
    await (await over).finalised;
    expect(edge.passed()).toBe(passed);
    for (const body of [
      answer(first.t),
      answer(first.t, a, a),
      answer(first.t, a, b),
      answer(first.t, a.slice(0, -1)),
      answer(first.t, "private details"),
      { ...valid, schema: { "?commit": "string" } },
      { ...valid, t: first.t - 1 },
    ]) {
      const before = edge.passed();
      const held = edge.nextMetadata(() => Response.json(body));
      expect(await failure(history())).toContain("unique commit");
      expect((await held).t).toBe(first.t);
      expect(edge.passed()).toBe(before);
    }
    for (const broken of [
      { t: undefined },
      { t: first.t + 0.5 },
      { t: Number.MAX_SAFE_INTEGER + 1 },
      { rowCount: 2 },
      { hasMore: true },
      { hasMore: undefined },
    ]) {
      const before = edge.passed();
      const held = edge.nextMetadata(() => Response.json({ ...valid, ...broken }));
      expect(await failure(history())).toContain("invalid response");
      expect((await held).t).toBe(first.t);
      expect(edge.passed()).toBe(before);
    }
    // /info selected N. The two native lookups already see later writes.
    const before = edge.identityReads();
    const open = edge.nextMetadata(chunked(padded(answer(first.t + 1, a), cap)));
    const page = edge.next(() => Response.json([]));
    const close = edge.nextMetadata(() => Response.json(answer(first.t + 2, a)));
    expect(await bus.run("history", {})).toMatchObject({ t: first.t, currentHeadT: first.t + 2 });
    for (const read of [open, page, close]) expect((await read).t).toBe(first.t);
    expect((await page).digest).toBe("a".repeat(64));
    expect(edge.identityReads()).toEqual({
      info: before.info + 1,
      genesis: before.genesis + 2,
      metadata: before.metadata + 2,
    });

    await bus.append(message({ from: "claude/a", to: ["*"], body: "newer" }));
    const start = edge.nextMetadata(() => Response.json(answer(first.t + 1, a)));
    const result = edge.next(() => Response.json([]));
    const end = edge.nextMetadata(() => Response.json(answer(first.t + 1, b)));
    const call = bus.call("bus_run_query", { name: "history", t: first.t });
    expect(await failure(call)).toContain("selected commit changed");
    for (const read of [start, result, end]) expect((await read).t).toBe(first.t);
    expect((await result).digest).toBe("a".repeat(64));
    const real = await bus.run("history", {}, { t: first.t });
    expect(real.rows).toEqual(first.rows);
    expect(real.currentHeadT).toBe(first.t + 1);
    const explicit = edge.identityReads();
    const pinned = await bus.run("history", { limit: 1 }, { t: first.t + 1 });
    expect(pinned.next).toBeDefined();
    expect(edge.identityReads()).toEqual({
      info: explicit.info,
      genesis: explicit.genesis + 2,
      metadata: explicit.metadata + 2,
    });
    const continuation = { name: "history", args: { limit: 1 }, cursor: pinned.next };
    const get = () => bus.call("bus_run_query", continuation);
    // Use the real opening. Queue the closing fault only when the data request arrives.
    const replaceClose = async (body: unknown) => {
      const before = edge.identityReads();
      let closing: ReturnType<typeof edge.nextMetadata> | undefined;
      const arrived = edge.next(() => {
        closing = edge.nextMetadata(() => Response.json(body));
        return Response.json([]);
      });
      const error = await failure(get());
      expect((await arrived).t).toBe(pinned.t);
      expect((await closing)?.t).toBe(pinned.t);
      expect(edge.identityReads()).toEqual({
        info: before.info,
        genesis: before.genesis + 2,
        metadata: before.metadata + 2,
      });
      return error;
    };
    expect(await replaceClose(answer(pinned.t - 1))).toContain("ledger was replaced");
    expect(await replaceClose(answer(pinned.t))).toContain("unique commit");
    expect(await replaceClose({ ...answer(pinned.t, a), hasMore: true })).toContain(
      "invalid response"
    );
    expect(
      (await bus.run("history", continuation.args, { cursor: pinned.next })).rows
    ).toHaveLength(1);
  });

  test("genesis and the commit lookup share one observation deadline", async () => {
    const { bus, edge, history, failure } = await throughBoundary("metadata-deadline", {
      testClock: true,
    });
    const first = await bus.run("history", {});
    const reply = Promise.withResolvers<Response>();
    const genesis = edge.nextPin(() => reply.promise);
    const metadata = edge.nextMetadata(stallMidBody);
    const call = history();
    await genesis;
    await bus.adjust("7 seconds");
    reply.resolve(Response.json({ id: first.ledger }));
    const body = await metadata;
    await bus.adjust("2999 millis");
    expect(body.isFinalised()).toBe(false);
    await bus.adjust("1 millis");
    expect(await failure(call)).toBe("Fluree request timed out.");
    await body.finalised;
    expect((await bus.run("history", {})).rows).toEqual(first.rows);
  });

  test("a query stalled before headers or mid-body fails at the 10 s deadline, ends its request and returns its permit", async () => {
    const { bus, edge, history, raw, failure, poolHolds } = await throughBoundary("deadline", {
      testClock: true,
    });
    // Four permits, four held requests: two never send headers, two stop mid-body.
    const held = [
      edge.next(stallBeforeHeaders),
      edge.next(stallBeforeHeaders),
      edge.next(stallMidBody),
      edge.next(stallMidBody),
    ];
    const calls = [history(), raw(), history(), raw()];
    let settled = 0;
    for (const call of calls) call.then(() => (settled += 1));
    const requests = await Promise.all(held);
    await bus.adjust("9999 millis");
    await Bun.sleep(50);
    expect(settled).toBe(0);
    expect(requests.map((request) => request.isFinalised())).toEqual([false, false, false, false]);
    await bus.adjust("1 millis");
    for (const call of calls) expect(await failure(call)).toBe(DEADLINE);
    await Promise.all(requests.map((request) => request.finalised));
    // Every permit came back: four new queries are held at once.
    await poolHolds(4);
  });

  test("the saved-query deadline includes the shared permit wait", async () => {
    let queuedDeadline: (() => void) | undefined;
    const { bus, edge, history, raw, failure, poolHolds } = await throughBoundary(
      "saved-query-deadline",
      {
        testClock: true,
        onSleep: (milliseconds) => {
          if (milliseconds === 15_000) queuedDeadline?.();
        },
      }
    );
    const pinned = [
      edge.nextPin(stallBeforeHeaders),
      edge.nextPin(stallMidBody),
      edge.nextPin(stallBeforeHeaders),
      edge.nextPin(stallMidBody),
    ];
    const native = pinned.map(history);
    const heldPins = await Promise.all(pinned);
    const queuedQuery = edge.next(stallMidBody);
    const deadlineRegistered = new Promise<void>((resolve) => {
      queuedDeadline = resolve;
    });
    const queued = history();
    await deadlineRegistered;
    queuedDeadline = undefined;
    expect(heldPins.every((pin) => !pin.isFinalised())).toBe(true);

    // All four pins reach their own request deadline before the queued read runs.
    await bus.adjust("10 seconds");
    for (const call of native) expect(await failure(call)).toBe("Fluree request timed out.");
    await Promise.all(heldPins.map((pin) => pin.finalised));
    const heldQueued = await queuedQuery;
    const heldOthers = Array.from({ length: 3 }, () => edge.next(stallBeforeHeaders));
    const others = heldOthers.map(history);
    const blockers = await Promise.all(heldOthers);
    const passes = edge.passed();
    const sentinel = raw();
    await bus.adjust("4999 millis");
    expect(edge.passed()).toBe(passes);
    expect(heldQueued.isFinalised()).toBe(false);

    // No provider response was released. With three other permits held, the sentinel can
    // complete only if the queued call releases its own permit at the outer deadline.
    await bus.adjust("1 millis");
    expect(await failure(queued)).toBe("The saved query did not finish within 15 seconds.");
    await heldQueued.finalised;
    expect((await sentinel).isError).toBe(false);
    expect(blockers.every((request) => !request.isFinalised())).toBe(true);
    expect((await history()).isError).toBe(false);

    await bus.adjust("5 seconds");
    for (const call of others) expect(await failure(call)).toBe(DEADLINE);
    await poolHolds(4);
  });

  test("saved-query reads neither consume unread mail nor change its wake mark", async () => {
    const { bus } = await throughBoundary("query-unread");
    const recipient = { address: "query-reader", session: "query-reader-session" };
    const sender = { address: "query-writer", session: "query-writer-session" };
    for (const owner of [recipient, sender]) {
      await bus.ok("bus_join", { ...owner, runtime: "claude", cwd: "/tmp" });
    }
    const body = "Synthetic query and unread mail.";
    const id = "query-unread-fixture";
    await bus.append(message({ id, body, from: sender.address, to: [recipient.address] }));
    const snapshot = () =>
      bus.runtime.runPromise(Effect.flatMap(QueryGateway, (gateway) => gateway.pin));
    const cursor = () => bus.runtime.runPromise(mailboxPosition(recipient.address));
    const wake = () =>
      bus.runtime.runPromise(
        Effect.flatMap(BusFixture, (owner) => owner.wake(recipient.session, 1))
      );
    expect((await wake()).addresses).toEqual([recipient.address]);
    const before = await cursor();
    const pin = await snapshot();
    const options = { ledger: pin.incarnation, t: pin.head };
    expect((await bus.run("messages", { ids: [id] }, options)).rows).toMatchObject([{ id, body }]);
    expect((await bus.run("thread", { id }, options)).rows).toMatchObject([{ id, body }]);
    expect(await snapshot()).toEqual(pin);
    expect(await cursor()).toEqual(before);
    expect((await wake()).addresses).toEqual([]);
    expect((await bus.ok("bus_read", recipient)).messages).toMatchObject([{ id, body }]);
  });

  test("an MCP cancel ends its query and frees its permit at once; a lost connection's query ends by the deadline", async () => {
    const { bus, edge, history, raw, failure, poolHolds } = await throughBoundary("cancel", {
      testClock: true,
    });
    const abort = new AbortController();
    const heldCancelled = edge.next(stallBeforeHeaders);
    const cancelled = bus.client.callTool(
      { name: "bus_run_query", arguments: { name: "history", args: { limit: 5 } } },
      undefined,
      { signal: abort.signal }
    );
    const cancelledRequest = await heldCancelled;
    const lost = await bus.connect();
    const heldLost = edge.next(stallBeforeHeaders);
    const lostCall = lost.callTool({ name: "bus_query", arguments: { query: RAW } });
    const lostRequest = await heldLost;
    const heldOthers = [edge.next(stallMidBody), edge.next(stallMidBody)];
    const others = [history(), raw()];
    await Promise.all(heldOthers);

    // The pool is full. A cancel sent over MCP ends the request without the clock moving...
    abort.abort();
    await expect(cancelled).rejects.toThrow();
    await cancelledRequest.finalised;
    // ...and frees its permit: one more query is held while the other three still hold theirs.
    const heldNext = edge.next(stallBeforeHeaders);
    const nextCall = history();
    await heldNext;

    // A dropped connection sends no cancel; for it, only the deadline is promised.
    await lost.close();
    await expect(lostCall).rejects.toThrow();
    await bus.adjust("10 seconds");
    await lostRequest.finalised;
    for (const call of [...others, nextCall]) expect(await failure(call)).toBe(DEADLINE);
    await poolHolds(4);
  });

  test("responses are read up to their cap in chunks; one byte more is refused at once and its body cancelled", async () => {
    const { bus, edge, history, raw, failure } = await throughBoundary("response-caps");
    const agentJson = (t: number) => ({
      schema: { "?id": "xsd:string" },
      rows: [{ "?id": "x" }],
      t,
    });
    for (const [cap, call, body] of [
      [262_144, raw, agentJson],
      [33_554_432, history, () => []],
    ] as const) {
      const exact = edge.next((t, ended) => chunked(padded(body(t), cap))(t, ended));
      const answered = await call();
      expect(answered.isError).toBeFalsy();
      await exact;
      // Over by one byte, with the stream left open: only the bus's own count can end it.
      const over = edge.next((t, ended) =>
        chunked(padded(body(t), cap + 1), { open: true })(t, ended)
      );
      expect(await failure(call())).toBe(
        `Fluree's response exceeded ${cap} bytes; narrow the query.`
      );
      await (await over).finalised;
    }
    expect((await bus.ok("bus_query", { query: RAW })).rows).toHaveLength(1);
  });

  test("a raw first row too large for the envelope is refused even when Fluree reports no cut, counting UTF-8 bytes", async () => {
    const { bus, edge, failure } = await throughBoundary("raw-first-row");
    const bindings = (t: number, values: ReadonlyArray<string>) =>
      JSON.stringify({
        schema: { "?body": "xsd:string" },
        rows: values.map((value) => ({ "?body": value })),
        t,
      });
    // 70,000 ASCII bytes, and 66,000 UTF-8 bytes in 22,000 characters: neither fits 65,536.
    for (const value of ["z".repeat(70_000), "€".repeat(22_000)]) {
      const held = edge.next((t, ended) => chunked(bindings(t, [value]))(t, ended));
      const refusal = await failure(bus.call("bus_query", { query: RAW_BODY }));
      expect(refusal).toBe(
        `The first binding (row 1) at t=${(await held).t} alone exceeds the result byte limit; select fewer or shorter values.`
      );
    }
    // Two rows of 36,001 bytes in 12,001 characters each: one is kept, cut by bytes.
    const values = ["€".repeat(12_000) + "1", "€".repeat(12_000) + "2"];
    const held = edge.next((t, ended) => chunked(bindings(t, values))(t, ended));
    const result = await bus.ok("bus_query", { query: RAW_BODY });
    await held;
    expect(result.rows).toEqual([{ "?body": values[0] }]);
    expect(result).toMatchObject({ complete: false, cut: "bytes" });
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(65_536);
  });
});
