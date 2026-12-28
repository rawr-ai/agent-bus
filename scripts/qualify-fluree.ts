#!/usr/bin/env bun
import { Message, MessageJson, Origin, Presence } from "@agent-bus/protocol/messages";
import { type FlureeConfig, Ledger, type QueryGateway } from "@agent-bus/store/contract";
import { BunFileSystem, BunPath } from "@effect/platform-bun";
import { Effect, Fiber, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { toNode } from "../services/bus/src/service/db/stores/message-entry.ts";
import * as Catalogue from "../services/bus/src/service/model/policy/catalogue.ts";
import { storable } from "../services/bus/src/service/model/policy/entry-admission.ts";
import { incompleteMailbox } from "../services/bus/src/service/model/policy/mailbox-read.ts";
import * as Selections from "../services/bus/src/service/model/policy/ranked-selections.ts";
import { makeMailboxReader } from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import { BusFixture, layerBus } from "../test/bus-fixture.ts";
import { type Boundary, boundary, type Forwarded } from "../test/fluree-boundary.ts";
import { startFileFlureeServer } from "../test/fluree-file-server.ts";
/**
 * Qualifies the installed Fluree CLI as the bus store, on a durable
 * (file-backed) server in a temporary directory. Rerun after upgrading Fluree.
 *
 * 1. Restart and catch-up: a cursor taken before a server restart reads every
 *    message committed after it. A waiting reader finds new mail after restart.
 * 2. Search across the index boundary: with a 32 KiB indexing threshold on an
 *    already indexed store, full-text search finds both indexed messages and a
 *    fresh body, including after restart. Observe a first subject before coverage,
 *    require it at the same data cut after catch-up, then test a fresh subject.
 * 3. Snapshot resume: a saved-query traversal pinned at one commit, interrupted
 *    by a server restart and by later appends, resumes from its cursor with
 *    exactly the rows a single uninterrupted read at that commit returns.
 * 4. Guarded replacement, on a ledger of its own: a write that moves a scope's
 *    current-revision pointer only while the pointer still names the revision
 *    the writer read, and in the same commit records an immutable witness and
 *    one ordinary notification. See docs/platforms/fluree.md#conditional-updates
 *    for the reviewed staging and commit path. The version check identifies
 *    the release whose source was reviewed. It cannot attest a build.
 *    The run checks what a client can see: a
 *    stale writer writes nothing, a success status or a later t is not
 *    evidence of applying and the operation's own witness is, an operation id
 *    that already has a witness can't be reused for another request, a lost
 *    acknowledgement stays unknown until its witness is found, and an
 *    identical replay never notifies twice. Its races overlap at the client;
 *    they cannot show that the two writes overlapped inside Fluree.
 * 5. Guarded presence, on the same ledger, through the production Ledger: a
 *    join, takeover or leave lands only if no presence for its address was
 *    asserted after the commit its decision read. A stale attempt writes
 *    nothing, another address's presence doesn't block, an admitted id is never
 *    stored twice, and of two attempts on one basis exactly one lands.
 *
 * The server requires a token, as the installed one does. It runs under a supervisor, so a
 * run killed before its cleanup still stops it ([supervised](../test/supervised.ts)).
 */
import { layerFluree } from "../test/fluree-fixture.ts";
import { takeMail } from "../test/mailbox-reader.ts";

const fluree = Bun.which("fluree");
if (fluree === null) throw new Error("fluree is not on PATH");

const reported = Bun.spawnSync([fluree, "--version"], { stderr: "ignore", timeout: 10_000 });
if (!reported.success) throw new Error("Could not read the Fluree version.");
const version = reported.stdout.toString().trim();
const reviewed = "fluree 4.2.9";
if (version !== reviewed) {
  throw new Error(
    `Expected ${reviewed} on PATH, found ${version}. See docs/runbooks/upgrade.md before changing the reviewed release.`
  );
}
console.log(
  `PASS reported Fluree release matches the source review (${version}, fluree/db 4b8fa30e4b20b7043751a4c41cc6218f4afce8c8)`
);

const server = await startFileFlureeServer(fluree);
const config = server.freshLedger("agent-bus-qualify");
const { token } = config;
const api = `${config.url}/v1/fluree`;
const restart = (threshold?: number | "default") => server.restart(fluree, threshold);

const indexState = async () => {
  const info = (await server
    .fetch(`${api}/info/${encodeURIComponent(config.ledger)}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    .then((r) => r.json())) as {
    commitId: string;
    ledger: { "commit-t": number; "index-t": number };
  };
  const head = info.ledger["commit-t"];
  return { head, id: info.commitId, lag: head - info.ledger["index-t"] };
};

const indexLag = async () => (await indexState()).lag;

const waitForIndex = async () => {
  for (let attempt = 0; attempt < 300; attempt++) {
    if ((await indexLag()) === 0) return;
    await Bun.sleep(100);
  }
  throw new Error("background index did not catch up");
};

const platform = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
  FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, server.fetch)))
);
const busLayer = (store: FlureeConfig = config) =>
  layerBus("qualification-installation").pipe(
    Layer.provideMerge(layerFluree(store)),
    Layer.provide(platform)
  );
const withBus = <A, E>(
  effect: Effect.Effect<A, E, BusFixture | QueryGateway | Ledger>,
  store: FlureeConfig = config
) => Effect.runPromise(Effect.provide(effect, busLayer(store)));

const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail === "" ? "" : ` (${detail})`}`);
  if (!ok) process.exitCode = 1;
};

const search = (text: string, t?: number) =>
  withBus(
    Catalogue.search
      .run({ text, limit: 10 }, t === undefined ? {} : { t }, undefined)
      .pipe(
        Effect.provideServiceEffect(
          Selections.RankedSelections,
          Selections.make(Selections.PROCESS_POLICY)
        )
      )
  ).then((page) => {
    check(
      `intact ranking for "${text}" at t=${page.t}`,
      (t === undefined || page.t === t) &&
        !page.complete &&
        page.exhausted &&
        page.damagedTotal === 0 &&
        page.selection?.truncated === false &&
        page.selection.entries === page.rows.length
    );
    return page.rows;
  });

/** One history page at `t`, or the page after `cursor`. */
const historyPage = (input: { readonly t?: number; readonly cursor?: string }) =>
  withBus(Catalogue.history.run({ kinds: ["message"], limit: 7 }, input, undefined));

/** The qualification's two sessions. */
const READER = "qualify-reader";
const SENDER = "qualify-sender";

const bodies = (messages: ReadonlyArray<{ readonly body: string }>) =>
  messages.map((message) => message.body).sort();

/** Qualification 4's ledger, reader and scopes. */
const GUARDED = { ...config, ledger: "agent-bus-qualify-guard:main" };
const GUARD_READER = "codex/guard-reader";
const JSON_AUTH = { "content-type": "application/json", authorization: `Bearer ${token}` };
const BUS_CONTEXT = {
  bus: "https://rawr.ai/ns/agent-bus#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
};
const scopeIri = (scope: string) => `urn:agent-bus:scope:${scope}`;
const revisionIri = (op: string) => `urn:agent-bus:revision:${op}`;
const messageIri = (id: string) => `urn:agent-bus:message:${id}`;

/** One intended replacement. Its operation id names the new revision, its witness and its notification. */
interface Replacement {
  readonly op: string;
  readonly scope: string;
  /** The revision the writer read, or null when it read no pointer. */
  readonly expected: string | null;
  readonly message: Message;
}

const replacement = (
  scope: string,
  expected: string | null,
  op = Bun.randomUUIDv7(),
  body = `${scope} is now ${op}`,
  from = "qualify/setter"
): Replacement => {
  return {
    op,
    scope,
    expected,
    message: new Message({
      id: op,
      ts: new Date().toISOString(),
      from,
      to: [GUARD_READER],
      kind: "message",
      body,
    }),
  };
};

const encodeMessage = Schema.encodeSync(MessageJson);

/**
 * How much of the write's condition to send. `full` is the candidate: the pointer still names
 * the expected revision and the operation has no witness yet. The others are controls.
 */
type Guard = "full" | "pointer" | "none";

/**
 * The candidate write. Fluree adds to a node that already exists, so without the witness
 * condition a reused operation id would move the pointer back to its old revision and
 * assert its notification a second time.
 */
const writeBody = (r: Replacement, guard: Guard) => {
  Effect.runSync(storable(r.message));
  const { "@context": _, ...notification } = toNode(r.message, encodeMessage(r.message));
  const current = { "@id": scopeIri(r.scope), "bus:revision": r.expected };
  const where =
    r.expected === null
      ? [
          ["optional", { "@id": scopeIri(r.scope), "bus:revision": "?current" }],
          ["filter", "(not (bound ?current))"],
        ]
      : [current];
  const unwitnessed = [
    ["optional", { "@id": revisionIri(r.op), "bus:entry": "?witnessed" }],
    ["filter", "(not (bound ?witnessed))"],
  ];
  return {
    "@context": BUS_CONTEXT,
    ...(guard === "none" ? {} : { where: guard === "full" ? [...where, ...unwitnessed] : where }),
    ...(r.expected === null ? {} : { delete: current }),
    insert: [
      { "@id": scopeIri(r.scope), "bus:revision": r.op },
      {
        "@id": revisionIri(r.op),
        "@type": "bus:Revision",
        "bus:scope": r.scope,
        ...(r.expected === null ? {} : { "bus:supersedes": r.expected }),
        "bus:entry": { "@id": messageIri(r.op) },
      },
      notification,
    ],
  };
};

const guardedQuery = async (body: object) =>
  (await server
    .fetch(`${api}/query`, {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({ "@context": BUS_CONTEXT, ...body }),
    })
    .then((r) => r.json())) as ReadonlyArray<unknown>;
const at = (t?: number) => (t === undefined ? GUARDED.ledger : `${GUARDED.ledger}@t:${t}`);
const guardedHead = async () =>
  (
    (await server
      .fetch(`${api}/info/${encodeURIComponent(GUARDED.ledger)}`, {
        headers: JSON_AUTH,
      })
      .then((r) => r.json())) as { ledger: { t: number } }
  ).ledger.t;
const pointerAt = async (scope: string, t?: number) =>
  [
    ...((await guardedQuery({
      from: at(t),
      select: "?r",
      where: { "@id": scopeIri(scope), "bus:revision": "?r" },
    })) as ReadonlyArray<string>),
  ].sort();
const witnessedAt = async (op: string, t?: number) =>
  (
    await guardedQuery({
      from: at(t),
      select: "?e",
      where: { "@id": revisionIri(op), "bus:entry": "?e" },
    })
  ).length === 1;
/** Whether the operation's witness at `t` is there, and whether it records this very request. */
const witnessOf = async (r: Replacement, t?: number) => {
  const rows = (await guardedQuery({
    from: at(t),
    select: ["?scope", "?supersedes", "?json"],
    where: [
      { "@id": revisionIri(r.op), "bus:scope": "?scope", "bus:entry": "?entry" },
      ["optional", { "@id": revisionIri(r.op), "bus:supersedes": "?supersedes" }],
      { "@id": "?entry", "bus:json": "?json" },
    ],
  })) as ReadonlyArray<readonly [string, string | null, string]>;
  const [row] = rows;
  if (row === undefined) return "absent";
  return rows.length === 1 &&
    row[0] === r.scope &&
    (row[1] ?? null) === r.expected &&
    row[2] === encodeMessage(r.message)
    ? "matches"
    : "differs";
};
/**
 * How many commits asserted an entry's stored JSON, read from history rather than from any
 * classifier. The entry is bound through `values` as an IRI, as the catalogue binds a focus:
 * a bare string there is a literal and silently matches nothing.
 */
const carrierAssertions = async (ids: ReadonlyArray<string>) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.Tuple([Schema.String, Schema.Int])))(
    await guardedQuery({
      from: at(1),
      to: at(await guardedHead()),
      select: ["?m", "?t"],
      values: [["?m"], ids.map((id) => [{ "@type": "@id", "@value": messageIri(id) }])],
      where: [{ "@id": "?m", "bus:json": { "@value": "?json", "@t": "?t", "@op": true } }],
    })
  );
const assertions = async (id: string) => (await carrierAssertions([id])).length;

const joined = (from: string, session: string) =>
  new Message({
    id: Bun.randomUUIDv7(),
    ts: new Date().toISOString(),
    from,
    to: ["*"],
    kind: "presence",
    body: `${from} joined`,
    origin: new Origin({ host: "qualify", cwd: "/qualify" }),
    presence: new Presence({ runtime: "claude", status: "joined", topics: [], session }),
  });

const qualifyGuardedPresence = async () => {
  const x = "claude/presence-x";
  const outcome = await withBus(
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      const basis = (yield* ledger.presenceAt()).cut;
      const first = joined(x, "first");
      const admitted = yield* ledger.admit(first, basis);
      // Decided at the same basis, so it is stale once the first lands.
      const stale = joined(x, "stale");
      const refused = yield* ledger.admit(stale, basis);
      const after = admitted.status === "ADMITTED" ? admitted.cut : basis;
      const other = yield* ledger.admit(joined("claude/presence-y", "other"), after);
      const unblocked = joined(x, "unblocked");
      const notBlocked = yield* ledger.admit(unblocked, after);
      const replayBasis = notBlocked.status === "ADMITTED" ? notBlocked.cut : after;
      const replay = yield* ledger.admit(unblocked, replayBasis);
      const raceBasis = (yield* ledger.presenceAt()).cut;
      const racers = [joined("claude/presence-z", "a"), joined("claude/presence-z", "b")];
      const raced = yield* Effect.all(
        racers.map((racer) => ledger.admit(racer, raceBasis)),
        { concurrency: "unbounded" }
      );
      return {
        first,
        admitted,
        stale,
        refused,
        other,
        unblocked,
        notBlocked,
        replay,
        racers,
        raced,
      };
    }),
    GUARDED
  );
  check(
    "a free presence lands at a commit past its basis",
    outcome.admitted.status === "ADMITTED" && (await assertions(outcome.first.id)) === 1
  );
  check(
    "a stale presence is refused and writes nothing",
    outcome.refused.status === "REFUSED" && (await assertions(outcome.stale.id)) === 0,
    outcome.refused.status
  );
  check(
    "another address's presence does not block",
    outcome.other.status === "ADMITTED" && outcome.notBlocked.status === "ADMITTED"
  );
  check(
    "an admitted id replayed from its own commit is refused and stored once",
    outcome.replay.status === "REFUSED" && (await assertions(outcome.unblocked.id)) === 1,
    outcome.replay.status
  );
  const landed = await Promise.all(outcome.racers.map((racer) => assertions(racer.id)));
  check(
    "of two presences on one basis exactly one lands, and the other writes nothing",
    outcome.raced.filter((r) => r.status === "ADMITTED").length === 1 &&
      outcome.raced.filter((r) => r.status === "REFUSED").length === 1 &&
      [...landed].sort().join() === "0,1",
    outcome.raced.map((r) => r.status).join(" ")
  );
};

type Outcome = "applied" | "not applied" | "identity mismatch" | "unknown";
interface Sent {
  readonly outcome: Outcome;
  /** The response's t, when Fluree answered. */
  readonly t?: number;
  readonly started: number;
  readonly ended: number;
}

/**
 * Sends a write and classifies it by its witness at the response's t: applied only when the
 * witness records this request, an identity mismatch when it records another. No response,
 * or any status but success, is unknown: the write may still have applied.
 */
const send = async (
  r: Replacement,
  options: { readonly relay?: Boundary; readonly guard?: Guard } = {}
): Promise<Sent> => {
  const started = performance.now();
  const path = `/v1/fluree/update?ledger=${encodeURIComponent(GUARDED.ledger)}`;
  const target = options.relay ?? server;
  const request = options.relay === undefined ? server.fetch : fetch;
  try {
    const response = await request(target.url + path, {
      redirect: "error",
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify(writeBody(r, options.guard ?? "full")),
    });
    const ended = performance.now();
    if (!response.ok) return { outcome: "unknown", started, ended };
    const { t } = (await response.json()) as { t: number };
    const witness = await witnessOf(r, t);
    const outcome =
      witness === "matches"
        ? "applied"
        : witness === "differs"
          ? "identity mismatch"
          : "not applied";
    return { outcome, t, started, ended };
  } catch {
    return { outcome: "unknown", started, ended: performance.now() };
  }
};

/** One bounded reconciliation: the request's witness at a fresh cut proves it applied; absence proves nothing. */
const reconcile = async (r: Replacement): Promise<Outcome> => {
  const witness = await witnessOf(r);
  return witness === "matches"
    ? "applied"
    : witness === "differs"
      ? "identity mismatch"
      : "unknown";
};

const same = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  JSON.stringify(a) === JSON.stringify(b);

const qualifyGuardedReplacement = async () => {
  // The production layer creates the ledger, joins the reader and writes one ordinary entry,
  // which calibrates the history oracle before a zero from it is read as absence.
  const ordinary = await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      yield* bus.join({
        address: GUARD_READER,
        runtime: "codex",
        session: READER,
        cwd: "/qualify",
      });
      yield* bus.join({ address: "claude/a", runtime: "claude", session: SENDER, cwd: "/qualify" });
      return (yield* bus.publish({
        from: "claude/a",
        session: SENDER,
        to: [GUARD_READER],
        body: "ordinary",
      })).message;
    }),
    GUARDED
  );
  const calibrated =
    (await assertions(ordinary.id)) === 1 && (await assertions("never-written")) === 0;
  check("history oracle counts a known ordinary entry once", calibrated);
  if (!calibrated) return;
  /** Entries the reader should receive, by id. */
  const notified = [ordinary.id];

  // First set; a late first set finds the pointer and writes nothing; so does a mismatch.
  const first = replacement("a", null);
  const firstSent = await send(first);
  notified.push(first.op);
  check(
    "first set applies",
    firstSent.outcome === "applied" &&
      same(await pointerAt("a"), [first.op]) &&
      (await assertions(first.op)) === 1
  );
  const head = await guardedHead();
  const late = replacement("a", null);
  const lateSent = await send(late);
  const mismatch = replacement("a", "never-a-revision");
  const mismatchSent = await send(mismatch);
  check(
    "late first set and mismatched revision are successful no-ops",
    lateSent.outcome === "not applied" &&
      mismatchSent.outcome === "not applied" &&
      lateSent.t === head &&
      mismatchSent.t === head &&
      (await guardedHead()) === head &&
      (await assertions(late.op)) + (await assertions(mismatch.op)) === 0,
    `head stays ${head}`
  );

  // Scope b is set once and never moves with scope a.
  const other = replacement("b", null);
  await send(other);
  notified.push(other.op);

  // An unrelated commit does not stop a replacement; a writer that read the replaced
  // revision then writes nothing, although its response's t is past what it read.
  const read = await guardedHead();
  const unrelated = replacement("c", null);
  await send(unrelated);
  notified.push(unrelated.op);
  const toS = replacement("a", first.op);
  const sentS = await send(toS);
  notified.push(toS.op);
  check("replacement applies after an unrelated commit", sentS.outcome === "applied");
  const toT = replacement("a", toS.op);
  const sentT = await send(toT);
  notified.push(toT.op);
  const stale = replacement("a", toS.op);
  const staleSent = await send(stale);
  check(
    "stale writer writes nothing",
    sentT.outcome === "applied" &&
      staleSent.outcome === "not applied" &&
      same(await pointerAt("a"), [toT.op]) &&
      !(await witnessedAt(stale.op)) &&
      (await assertions(stale.op)) === 0
  );
  check(
    "control: classifying by t advancement calls the stale write applied",
    staleSent.t !== undefined && staleSent.t > read,
    `read at ${read}, answered at ${staleSent.t}`
  );

  // Each transition is visible exactly from its own commit; witnesses are never retracted.
  const tS = sentS.t ?? 0;
  const tT = sentT.t ?? 0;
  check(
    "historical cuts",
    same(await pointerAt("a", tS - 1), [first.op]) &&
      same(await pointerAt("a", tS), [toS.op]) &&
      same(await pointerAt("a", tT - 1), [toS.op]) &&
      same(await pointerAt("a", tT), [toT.op]) &&
      !(await witnessedAt(toS.op, tS - 1)) &&
      (await witnessedAt(toS.op, tS)) &&
      (await witnessedAt(toS.op)),
    `t ${tS - 1} -> ${tS} -> ${tT}`
  );
  check("other scope unchanged", same(await pointerAt("b"), [other.op]));

  // A request that reuses an already witnessed operation id changes nothing and is an identity
  // mismatch. The control drops only the witness condition.
  const reuse = async (scope: string, guard: Guard) => {
    const base = replacement(scope, null);
    await send(base);
    const next = replacement(scope, base.op);
    await send(next);
    const conflicting = replacement(
      scope,
      next.op,
      base.op,
      "another request",
      "qualify/other-setter"
    );
    return { base, next, conflicting, sent: await send(conflicting, { guard }) };
  };
  const reused = await reuse("reuse", "full");
  notified.push(reused.base.op, reused.next.op);
  check(
    "reusing a witnessed operation id is an identity mismatch and changes nothing",
    reused.sent.outcome === "identity mismatch" &&
      same(await pointerAt("reuse"), [reused.next.op]) &&
      (await assertions(reused.base.op)) === 1
  );
  // Control: without its condition the same stale write lands and the pointer forks.
  const unguarded = replacement("a", toS.op);
  const unguardedSent = await send(unguarded, { guard: "none" });
  notified.push(unguarded.op);
  check(
    "control: dropping the condition lets the stale write land",
    unguardedSent.outcome === "applied" && (await pointerAt("a")).length === 2
  );

  // Two writers that read the same revision; exactly one may apply. Client overlap only.
  const TRIALS = 20;
  let single = 0;
  let overlapped = 0;
  for (let trial = 0; trial < TRIALS; trial++) {
    const scope = `race-${trial}`;
    const base = replacement(scope, null);
    await send(base);
    notified.push(base.op);
    const writers = [replacement(scope, base.op), replacement(scope, base.op)];
    const sent = await Promise.all(writers.map((writer) => send(writer)));
    if (Math.min(...sent.map((s) => s.ended)) > Math.max(...sent.map((s) => s.started)))
      overlapped += 1;
    const winners = writers.filter((_, i) => sent[i]?.outcome === "applied");
    notified.push(...winners.map((winner) => winner.op));
    const counts = await Promise.all(writers.map((writer) => assertions(writer.op)));
    if (
      winners.length === 1 &&
      sent.every((s) => s.outcome !== "unknown") &&
      same(await pointerAt(scope), [winners[0]?.op ?? ""]) &&
      counts.reduce((a, b) => a + b, 0) === 1
    )
      single += 1;
  }
  check(
    "one writer applies in each race",
    single === TRIALS,
    `${single}/${TRIALS}; overlapping at the client in ${overlapped}`
  );

  // The update reaches Fluree and its acknowledgement is lost.
  const relay = boundary(config.url, { fetch: server.fetch });
  try {
    const before = replacement("lost", null);
    await send(before);
    notified.push(before.op);
    const lost = replacement("lost", before.op);
    const forwarded = relay.loseNextUpdate();
    const lostSent = await send(lost, { relay });
    // The client can fail before the boundary takes the update, so the wait is bounded too.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      forwarded,
      new Promise<Forwarded>((settle) => {
        timer = setTimeout(() => settle({ failed: "the boundary never took the update" }), 35_000);
      }),
    ]);
    clearTimeout(timer);
    const status = "status" in outcome ? String(outcome.status) : `no response: ${outcome.failed}`;
    const reconciled = await reconcile(lost);
    const replayed = await send(lost);
    notified.push(lost.op);
    check(
      "lost acknowledgement is unknown, its witness reconciles it, and replay does not notify twice",
      "status" in outcome &&
        outcome.status === 200 &&
        lostSent.outcome === "unknown" &&
        reconciled === "applied" &&
        replayed.outcome === "applied" &&
        (await assertions(lost.op)) === 1 &&
        same(await pointerAt("lost"), [lost.op]),
      `Fluree answered ${status}; client saw ${lostSent.outcome}, reconciled ${reconciled}, replay ${replayed.outcome}`
    );
  } finally {
    relay.stop();
  }

  // A request that never reached Fluree has no witness, and reconciling it stays unknown:
  // absence alone is not evidence that the write failed, and looking changes nothing.
  const unsent = replacement("unsent", null);
  const unsentHead = await guardedHead();
  const unsentReconciled = await reconcile(unsent);
  check(
    "reconciling a write with no witness stays unknown and changes nothing",
    unsentReconciled === "unknown" &&
      (await pointerAt("unsent")).length === 0 &&
      (await assertions(unsent.op)) === 0 &&
      (await guardedHead()) === unsentHead,
    `reconciled ${unsentReconciled}`
  );

  // The production read path delivers each applied write's notification once, and nothing else.
  const received = await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      return yield* takeMail(bus, GUARD_READER, READER);
    }),
    GUARDED
  );
  const stored = await carrierAssertions(notified);
  const complete =
    same(stored.map(([subject]) => subject).sort(), notified.map(messageIri).sort()) &&
    same(
      received.map((m) => m.id),
      notified
    );
  check(
    "reader receives one notification per applied write",
    complete,
    `${received.length} of ${notified.length}`
  );
  if (!complete) return;

  // Only now introduce a damaged message group: a second assertion under an existing id.
  const pointerOnly = await reuse("reuse-control", "pointer");
  const duplicated = await carrierAssertions([pointerOnly.base.op]);
  const firstAt = Math.min(...duplicated.map(([, t]) => t));
  const duplicateAt = Math.max(...duplicated.map(([, t]) => t));
  const duplicate =
    duplicated.length === 2 &&
    firstAt < duplicateAt &&
    pointerOnly.sent.t === duplicateAt &&
    same(await pointerAt("reuse-control"), [pointerOnly.base.op]) &&
    duplicated.every(([subject]) => subject === messageIri(pointerOnly.base.op));
  check(
    "control: without the witness condition, reuse restores an old revision and asserts its notification twice",
    duplicate,
    `classified ${pointerOnly.sent.outcome}`
  );
  if (!duplicate) return;
  // The conflicting write adds another sender to the same subject. Its original unread group
  // no longer has routing facts from only its own commit; check that independently of take.
  const senderRows = await guardedQuery({
    from: at(firstAt),
    to: at(duplicateAt),
    select: ["?sender", "?t"],
    where: [
      {
        "@id": messageIri(pointerOnly.base.op),
        "bus:from": { "@value": "?sender", "@t": "?t", "@op": true },
      },
    ],
    orderBy: "?t",
  });
  const conflictingSenders =
    JSON.stringify(senderRows) ===
    JSON.stringify([
      [pointerOnly.base.message.from, firstAt],
      [pointerOnly.conflicting.message.from, duplicateAt],
    ]);
  check(
    "control: the duplicate commit added a second sender to the first unread subject",
    conflictingSenders,
    `${senderRows.length} sender assertions`
  );
  if (!conflictingSenders) return;
  const refused = await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      const ledger = yield* Ledger;
      const position = Effect.gen(function* () {
        const { cut } = yield* ledger.presenceAt();
        const state = yield* ledger.mailboxAt(GUARD_READER, cut);
        return { head: cut.head, position: state.status === "FOUND" ? state.position : undefined };
      });
      const before = yield* position;
      const take = Effect.result(takeMail(bus, GUARD_READER, READER));
      const first = yield* take;
      const second = yield* take;
      const after = yield* position;
      const correct = [first, second].every(
        (result) =>
          result._tag === "Failure" &&
          result.failure._tag === "LedgerError" &&
          result.failure.message === incompleteMailbox(firstAt).message
      );
      return {
        correct:
          correct &&
          before.position !== undefined &&
          before.position === after.position &&
          before.position < firstAt &&
          before.head === duplicateAt &&
          after.head === before.head,
        detail: `first t=${firstAt}, duplicate t=${duplicateAt}; positions ${before.position}/${after.position}; heads ${before.head}/${after.head}`,
      };
    }),
    GUARDED
  );
  check(
    "reader refuses the duplicate group without advancing its position or the ledger",
    refused.correct,
    refused.detail
  );
};

try {
  const corpus = Array.from({ length: 50 }, (_, i) => `routine status update ${i}`);
  const indexedIds = await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      yield* bus.join({
        address: "codex/reader",
        runtime: "codex",
        session: READER,
        cwd: process.cwd(),
      });
      yield* bus.join({
        address: "claude/a",
        runtime: "claude",
        session: SENDER,
        cwd: process.cwd(),
      });
      const ids: string[] = [];
      for (const body of ["indexed: deploying the adapters", ...corpus]) {
        const sent = yield* bus.publish({ from: "claude/a", session: SENDER, to: ["*"], body });
        ids.push(sent.message.id);
      }
      return ids;
    })
  );
  await waitForIndex();
  check("corpus indexed", (await indexLag()) === 0);

  // Use the same config-file setting as the installed-provider procedure.
  // Only bodies have indexed values. The subject shares "indexed" with the first
  // body and has a second term of its own. Keep this commit below the threshold.
  await restart(32_768);
  const sendWithSubject = (subject: string, body: string) =>
    withBus(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        return yield* bus.publish({ from: "claude/a", session: SENDER, to: ["*"], subject, body });
      })
    );
  const canary = await sendWithSubject("indexed orchard", "canary: redeployed adapter");
  await Bun.sleep(1_000);
  const canaryState = await indexState();
  check("idle canary stays below the indexing threshold", canaryState.lag === 1);

  const peek = await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      return yield* makeMailboxReader(bus.mailbox).read({
        address: "codex/reader",
        session: READER,
        peek: true,
      });
    })
  );
  const canaryVisible = (row: Pick<Catalogue.SearchRow, "id" | "body" | "subject">) =>
    row.id === canary.message.id &&
    row.body === canary.message.body &&
    row.subject === "indexed orchard";
  check("mailbox sees both fields before indexing", peek.messages.some(canaryVisible));

  const searchHeld = await search("deploy adapters", canaryState.head);
  const expected = ["canary: redeployed adapter", "indexed: deploying the adapters"];
  check(
    "search spans indexed and novelty",
    JSON.stringify(bodies(searchHeld)) === JSON.stringify(expected),
    bodies(searchHeld).join(" | ")
  );

  const checkFirstSubject = async (covered: boolean) => {
    const title = await search("orchard", canaryState.head);
    const shared = await search("indexed", canaryState.head);
    // A future provider could find either match earlier. Only require both once covered.
    const includesSubject = (rows: ReadonlyArray<Catalogue.SearchRow>) =>
      (rows.length === 1 && rows.some((row) => canaryVisible(row) && row.t === canaryState.head)) ||
      (!covered && rows.length === 0);
    const bodyId = indexedIds[0];
    check(
      covered ? "indexed subject at the original cut" : "first subject during index lag",
      includesSubject(title) &&
        shared.filter((row) => row.id === bodyId).length === 1 &&
        includesSubject(shared.filter((row) => row.id !== bodyId)),
      `subject ${title.length}, shared term ${shared.length}`
    );
  };
  await checkFirstSubject(false);
  const afterSearch = await indexState();
  check(
    "first subject observed before coverage",
    afterSearch.id === canaryState.id && afterSearch.lag === 1
  );

  await restart();
  const unauthenticated = await server.fetch(`${api}/info/${encodeURIComponent(config.ledger)}`);
  check("reopened provider still requires authentication", unauthenticated.status === 401);
  await unauthenticated.body?.cancel();
  const searchRecovered = await search("deploy adapters", canaryState.head);
  const recoveredState = await indexState();
  check(
    "restart reopens the same commit with both search matches",
    recoveredState.head === canaryState.head &&
      typeof canaryState.id === "string" &&
      recoveredState.id === canaryState.id &&
      JSON.stringify(bodies(searchRecovered).sort()) === JSON.stringify([...expected].sort()),
    `index lag ${recoveredState.lag}, ${bodies(searchRecovered).length} search matches`
  );

  const caughtUp = await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      const recovered = yield* takeMail(bus, "codex/reader", READER);
      const again = yield* takeMail(bus, "codex/reader", READER);
      return { recovered, again };
    })
  );
  const published = [...indexedIds, canary.message.id];
  check(
    "cursor delivers indexed and recovered novelty messages once",
    new Set(published).size === corpus.length + 2 &&
      same(
        caughtUp.recovered.map(({ id }) => id),
        published
      ) &&
      caughtUp.recovered.at(-1)?.body === "canary: redeployed adapter" &&
      caughtUp.again.length === 0,
    `${caughtUp.recovered.length} messages`
  );

  // A waiting reader survives the server restarting underneath its event stream.
  const woken = await Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const bus = yield* BusFixture;
        const waiting = yield* Effect.forkChild(
          Effect.map(
            makeMailboxReader(bus.mailbox).wait({
              address: "codex/reader",
              session: READER,
              timeoutSeconds: 60,
            }),
            ({ messages }) => messages
          )
        );
        yield* Effect.sleep("500 millis");
        yield* Effect.promise(() => restart());
        const sent = Date.now();
        yield* bus.publish({
          from: "claude/a",
          session: SENDER,
          to: ["codex/reader"],
          body: "after restart",
        });
        const messages = yield* Fiber.join(waiting);
        return { messages, ms: Date.now() - sent };
      }),
      busLayer()
    )
  );
  check(
    "waiting reader woken after restart",
    bodies(woken.messages).join() === "after restart",
    `${woken.ms} ms`
  );
  check("sub-threshold writes after restart remain in novelty", (await indexLag()) > 0);

  await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      // One commit crosses the threshold on its own, leaving no later writes to index.
      yield* bus.publish({
        from: "claude/a",
        session: SENDER,
        to: ["*"],
        body: "threshold ballast ".repeat(1_400),
      });
    })
  );
  await waitForIndex();
  await checkFirstSubject(true);
  const searchIndexed = await search("deploy adapters");
  check(
    "same matches once indexed",
    JSON.stringify(bodies(searchIndexed)) === JSON.stringify(expected),
    bodies(searchIndexed).join(" | ")
  );

  const fresh = await sendWithSubject("violet", "routine status update");
  const before = await indexState();
  const hits = await search("violet", before.head);
  const after = await indexState();
  check(
    "a fresh subject matches before the next index",
    before.lag === 1 &&
      after.lag === 1 &&
      before.id === after.id &&
      hits.length === 1 &&
      hits[0]?.id === fresh.message.id &&
      hits[0].t === before.head &&
      hits[0].subject === fresh.message.subject
  );

  await restart("default");

  // A pinned traversal survives a restart and later appends, resuming at its own t.
  const first = await historyPage({});
  const pinned = first.t;
  const whole = await withBus(
    Catalogue.history.run({ kinds: ["message"], limit: 200 }, { t: pinned }, undefined)
  );
  await restart();
  await withBus(
    Effect.gen(function* () {
      const bus = yield* BusFixture;
      yield* bus.publish({ from: "claude/a", session: SENDER, to: ["*"], body: "after the pin" });
    })
  );
  const resumed = [...first.rows];
  let next = first.next;
  let last = first;
  while (next !== undefined) {
    last = await historyPage({ cursor: next });
    resumed.push(...last.rows);
    next = last.next;
  }
  const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id).join();
  check(
    "cursor resumes across restart at its snapshot",
    ids(resumed) === ids(whole.rows) && whole.complete && last.complete && last.t === pinned,
    `${resumed.length} rows at t=${pinned}, head now ${last.currentHeadT ?? pinned}`
  );

  await qualifyGuardedReplacement();
  await qualifyGuardedPresence();
} finally {
  await server.stop();
}
