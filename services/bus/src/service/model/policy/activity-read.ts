import { type ActivityReason, type MuteScope } from "@agent-bus/protocol/activity";
import { LedgerError } from "@agent-bus/protocol/errors";
import { type Message, MessageJson } from "@agent-bus/protocol/messages";
import type { DirectScan, Logged, QueryGateway } from "@agent-bus/store/contract";
import { Effect, Option, Schema } from "effect";
import {
  type Activity,
  AddressCommandJson,
  activityAt,
  foldStanding,
  needsScan,
  qualifies,
} from "./activity";
import { COMMAND_PREFIX, messageIri } from "./entry-identity.ts";
import { assertionAt, type EntryPage, entryRowsAt, validEntryPage } from "./query-page";

/**
 * The one indexed basis for activity (docs/frames/reachable-inactivity.md, "One basis"): the
 * presence and command log, and the direct candidates after an anchor, read at one pinned
 * commit. The Fluree ledger serves delivery from it, and the catalogue serves queries.
 */
type Gateway = Pick<QueryGateway["Service"], "jsonld">;

/** Direct candidates read per query, and the most read before a scan is incomplete. */
const DIRECT_PAGE = 200;
const DIRECT_PAGES = 50;

const invalidResponse = () => new LedgerError({ message: "Fluree returned an invalid response." });
const decodeRows =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (value: unknown) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(invalidResponse));

const presenceRows = (t: number) =>
  Schema.Array(
    Schema.Tuple([
      Schema.String,
      Schema.NullOr(assertionAt(t)),
      Schema.NullOr(assertionAt(t)),
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.String),
    ])
  );
const commandRows = (t: number) =>
  Schema.Array(
    Schema.Tuple([Schema.String, Schema.NullOr(Schema.String), Schema.NullOr(assertionAt(t))])
  );
const decodeEntry = Schema.decodeUnknownOption(MessageJson);
const decodeCommand = Schema.decodeUnknownOption(AddressCommandJson, {
  onExcessProperty: "error",
});

/** Rows of (t, id, json) grouped by key: an entry stored with several JSON values is damaged. */
const grouped = (rows: ReadonlyArray<readonly [number, string, string | null]>) => {
  const groups = new Map<string, { t: number; id: string; json: string | null; copies: number }>();
  for (const [t, id, json] of rows) {
    const key = JSON.stringify([t, id]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { t, id, json, copies: 1 });
    else group.copies += 1;
  }
  return [...groups.values()];
};

/** An entry's decoded message, or nothing when it is missing, malformed, duplicated or misnamed. */
const entryOf = (group: ReturnType<typeof grouped>[number]) =>
  group.copies > 1 || group.json === null
    ? Option.none()
    : Option.filter(decodeEntry(group.json), (message) => message.id === group.id);

/**
 * Presence rows of (node, entry t, id t, id, json, from) grouped by node, each at its
 * entry's own commit, as the guarded presence read and the guard key on it. A node with several
 * ids, entries or senders, or with neither an id nor an entry, fails the read; one retracted
 * whole, its type included, is no longer a presence node and can't be seen.
 */
const presenceNodes = (
  rows: ReadonlyArray<
    readonly [string, number | null, number | null, string | null, string | null, string | null]
  >
) => {
  const nodes = new Map<
    string,
    {
      node: string;
      t: number | null;
      entryT: number | null;
      id: string | null;
      json: string | null;
      from: string | null;
      copies: number;
    }
  >();
  for (const [node, entryT, idT, id, json, from] of rows) {
    const t = entryT ?? idT;
    const found = nodes.get(node);
    if (found === undefined) nodes.set(node, { node, t, entryT, id, json, from, copies: 1 });
    else found.copies += 1;
  }
  return [...nodes.values()];
};

/**
 * A presence node's decoded entry, or nothing when it is missing, malformed, duplicated or
 * misnamed. A session-bearing entry must also be the presence its id names, recorded under its
 * own sender, as the guarded presence read requires: no standing rests on one it refuses.
 */
const presenceOf = (node: ReturnType<typeof presenceNodes>[number]) =>
  node.copies > 1 || node.json === null || node.id === null
    ? Option.none()
    : Option.filter(
        decodeEntry(node.json),
        (message) =>
          message.id === node.id &&
          (message.presence?.session === undefined ||
            (message.kind === "presence" &&
              node.node === messageIri(message.id) &&
              node.from === message.from))
      );

/**
 * A presence or command that can't be read: no standing can be established past it, so the
 * whole log fails. An address's activity is never shown, and its ownership never decided, from
 * a standing that may have lost its accepted mutes or a later holder.
 */
const undecodable = (t: number) =>
  Effect.fail(new LedgerError({ message: `A ledger entry at t=${t} could not be decoded.` }));

/**
 * Every typed presence node, each value a row of its own: nothing missing or repeated is dropped
 * or merged before the reader sees it. The guarded presence read and the activity log both ask it.
 */
export const PRESENCE_NODES = {
  select: ["?m", "?jt", "?it", "?id", "?json", "?from"],
  where: [
    { "@id": "?m", "@type": "bus:Presence" },
    // Keep the single-property lookups adjacent so Fluree can batch them by subject.
    // Ask for the JSON and ID dates independently. Either field can be missing or newer.
    ["optional", { "@id": "?m", "bus:json": "?json" }],
    ["optional", { "@id": "?m", "bus:id": "?id" }],
    ["optional", { "@id": "?m", "bus:from": "?from" }],
    ["bind", "?jt", "(t ?json)"],
    ["bind", "?it", "(t ?id)"],
  ],
  orderBy: "?m",
};

export interface LocatedPresence {
  readonly subject: string;
  /** Only the JSON assertion can identify a historical carrier; t may fall back to the id. */
  readonly entryT: number | null;
  readonly t: number;
  readonly message: Message;
}

/**
 * The presence entries of a `PRESENCE_NODES` response read at `t`, each at its own commit, in
 * commit order; or the read fails on the first node, in node order, no standing can rest on.
 * One law for the guarded presence read, which decides ownership, and the activity log.
 */
export const presencesOf = (response: unknown, t: number) =>
  Effect.gen(function* () {
    const rows = yield* decodeRows(presenceRows(t))(response);
    const entries: Array<LocatedPresence> = [];
    for (const node of presenceNodes(rows)) {
      // A node with no dated value has no commit of its own to name: the read's commit stands in.
      if (node.t === null) return yield* undecodable(t);
      const message = presenceOf(node);
      if (Option.isNone(message)) return yield* undecodable(node.t);
      entries.push({ t: node.t, entryT: node.entryT, subject: node.node, message: message.value });
    }
    return entries.sort((a, b) => a.t - b.t);
  });

/** Every presence entry and command node visible at `t`, in commit order. */
export const logAt = (gateway: Gateway, t: number, witness?: ReadonlyArray<LocatedPresence>) =>
  Effect.gen(function* () {
    const presences =
      witness ??
      (yield* gateway
        .jsonld(t, PRESENCE_NODES)
        .pipe(Effect.flatMap((response) => presencesOf(response, t))));
    const commands = yield* gateway
      .jsonld(t, {
        // Every typed command node, a missing value included: one isn't dropped from the fold.
        select: ["?c", "?json", "?t"],
        where: [
          { "@id": "?c", "@type": "bus:AddressCommand" },
          // A bare optional lets Fluree batch subject lookups, including at older cuts.
          ["optional", { "@id": "?c", "bus:command": "?json" }],
          ["bind", "?t", "(t ?json)"],
        ],
        orderBy: "?c",
      })
      .pipe(Effect.flatMap(decodeRows(commandRows(t))));
    const log: Array<Logged> = presences.map(({ t, message }) => ({
      kind: "presence",
      t,
      message,
    }));
    const nodes = new Map<string, Array<readonly [string, number]>>();
    for (const [subject, json, at] of commands) {
      // A command node with no value has no commit of its own to name: the read's commit does.
      if (json === null || at === null) return yield* undecodable(t);
      nodes.set(subject, [...(nodes.get(subject) ?? []), [json, at]]);
    }
    for (const [subject, values] of nodes) {
      const [only] = values;
      const command =
        values.length === 1 && only !== undefined && subject.startsWith(COMMAND_PREFIX)
          ? decodeCommand(only[0])
          : Option.none();
      const at = Math.max(...values.map(([, commit]) => commit));
      if (Option.isNone(command)) return yield* undecodable(at);
      log.push({
        kind: "command",
        t: at,
        operation: subject.slice(COMMAND_PREFIX.length),
        command: command.value,
      });
    }
    return log.sort((a, b) => a.t - b.t);
  });

type Anchor = { address: string; after: number };
const entryColumns = ["?t", "?id", "?json"];
const validDirectPage = (rows: EntryPage, after: number, key?: readonly [number, string]) =>
  (rows[0] === undefined || rows[0][0] > after) && validEntryPage(rows, DIRECT_PAGE, key, "after");

const directQuery = (address: string, after: number, key?: readonly [number, string]) => ({
  selectDistinct: entryColumns,
  where: [
    ["values", ["?recipient", [address]]],
    { "@id": "?m", "bus:to": "?recipient" },
    { "@id": "?m", "bus:id": { "@value": "?id", "@t": "?t" } },
    ["optional", { "@id": "?m", "bus:json": "?json" }],
    [
      "filter",
      key === undefined
        ? `(> ?t ${after})`
        : `(or (> ?t ${key[0]}) (and (= ?t ${key[0]}) (> ?id ${JSON.stringify(key[1])})))`,
    ],
  ],
  orderBy: ["?t", "?id"],
  limit: DIRECT_PAGE + 1,
});

/**
 * The direct candidates for `address` committed in (after, t], through the indexed `bus:to`,
 * each decoded from its stored JSON, which alone decides whether it qualifies. An indexed
 * sender never rules a damaged candidate out. Pages stop at the first qualifying message.
 */
export const directAt = (
  gateway: Gateway,
  address: string,
  after: number,
  t: number,
  first?: EntryPage
) =>
  Effect.gen(function* () {
    let damaged = false;
    let key: readonly [number, string] | undefined;
    for (let page = 0; page < DIRECT_PAGES; page++) {
      // The entire batch has passed the same check before any peer can request a continuation.
      const inBatch = page === 0 && first !== undefined;
      const rows = inBatch
        ? first
        : yield* gateway
            .jsonld(t, directQuery(address, after, key))
            .pipe(Effect.flatMap(decodeRows(entryRowsAt(t))));
      if (!inBatch && !validDirectPage(rows, after, key)) return yield* invalidResponse();
      const more = rows.length > DIRECT_PAGE;
      const groups = grouped(rows);
      // A full page's last entry may have more copies on the next page: leave it to that page.
      const whole = more && groups.length > 1 ? groups.slice(0, -1) : groups;
      for (const group of whole) {
        const message = entryOf(group);
        if (Option.isNone(message)) damaged = true;
        else if (qualifies(message.value, address)) {
          return {
            found: { ts: message.value.ts, t: group.t },
            damaged,
            complete: true,
          } satisfies DirectScan;
        }
        key = [group.t, group.id];
      }
      if (!more) return { damaged, complete: true } satisfies DirectScan;
    }
    return { damaged, complete: false } satisfies DirectScan;
  });

/** What queries show of an address's activity at their cut. */
export interface Shown {
  readonly activity: Activity;
  readonly activeSince?: string;
  /** With unknown only: why. */
  readonly activityReason?: ActivityReason;
  readonly mutes: ReadonlyArray<MuteScope>;
}

// Give each peer its own ordered first page. A single outer limit would let
// one busy address hide another address's only message.
const PEER_BATCH = 8;
const recipientRows = (t: number) =>
  Schema.Array(
    Schema.Tuple([Schema.String, assertionAt(t), Schema.String, Schema.NullOr(Schema.String)])
  );
const firstPages = (gateway: Gateway, t: number, anchors: ReadonlyArray<Anchor>) =>
  Effect.gen(function* () {
    if (anchors.length < 2) return;
    const select = ["?recipient", ...entryColumns];
    const union = anchors.map(({ address, after }) => [
      [
        "query",
        {
          "@context": { bus: "https://rawr.ai/ns/agent-bus#" },
          ...directQuery(address, after),
          selectDistinct: select,
        },
      ],
    ]);
    // The combined body may be too large even though every single page fits.
    // Only this local refusal allows independent requests at the same cut.
    const overflow = invalidResponse();
    const rows = yield* gateway
      .jsonld(
        t,
        {
          select,
          where: [["union", ...union]],
          orderBy: ["?recipient", "?t", "?id"],
        },
        overflow
      )
      .pipe(
        Effect.flatMap(decodeRows(recipientRows(t))),
        Effect.catchIf(
          (error) => error === overflow,
          () => Effect.succeed(undefined)
        )
      );
    if (rows === undefined) return;
    const grouped = new Map(
      anchors.map(({ address }) => [address, [] as Array<EntryPage[number]>])
    );
    for (const [address, at, id, json] of rows) {
      const group = grouped.get(address);
      if (group === undefined || group.length > DIRECT_PAGE) return yield* invalidResponse();
      group.push([at, id, json]);
    }
    for (const { address, after } of anchors) {
      const page = grouped.get(address);
      if (page === undefined || !validDirectPage(page, after)) return yield* invalidResponse();
    }
    return grouped;
  });

/** Activity and mutes at one cut. Peer listings can share first requests, never scan state. */
export const activitiesAt = (
  gateway: Gateway,
  t: number,
  addresses: Iterable<string>,
  mode: "individual" | "peers" = "individual"
) =>
  Effect.gen(function* () {
    const log = yield* logAt(gateway, t);
    const standings = new Map(
      [...new Set(addresses)].map((address) => [address, foldStanding(address, log)])
    );
    const anchors = [...standings].flatMap(([address, standing]) =>
      needsScan(standing) ? [{ address, after: standing.anchor.t }] : []
    );
    const scans = new Map<string, DirectScan>();
    for (let i = 0; i < anchors.length; i += PEER_BATCH) {
      const batch = anchors.slice(i, i + PEER_BATCH);
      const pages = mode === "peers" ? yield* firstPages(gateway, t, batch) : undefined;
      for (const { address, after } of batch) {
        scans.set(address, yield* directAt(gateway, address, after, t, pages?.get(address)));
      }
    }
    const shown = new Map<string, Shown>();
    for (const [address, standing] of standings) {
      shown.set(address, {
        ...activityAt(standing, scans.get(address)),
        mutes: [...standing.mutes],
      });
    }
    return shown;
  });
