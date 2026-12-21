import { Context, Effect, Latch, Layer, Option, Schedule, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  directAt,
  type LocatedPresence,
  logAt,
  PRESENCE_NODES,
  presencesOf,
} from "./activity-read.ts";
import { LedgerError, type Message, MessageJson } from "./domain.ts";
import {
  assertions,
  candidateEvents,
  changedRoutes,
  mailboxEvents,
  messageTypes,
  routingEvents,
  signedCarriers,
} from "./FlureeHistory.ts";
import { makeFlureeMailbox } from "./FlureeMailbox.ts";
import {
  makeOwnership,
  ownershipEra,
  predecessor,
  successor,
  type Transition,
  vacantSuccessor,
} from "./FlureePresence.ts";
import {
  type HistoryKind,
  type RequestKind,
  type RequestSummary,
  withRequestOrigin,
} from "./fluree-request-summary.ts";
import {
  HISTORY_DEADLINE,
  historyWindows,
  MAILBOX_WINDOW as READ_WINDOW,
} from "./history-windows.ts";
import {
  type Admission,
  type CommandRead,
  commandIri,
  type Designation,
  type DesignationResult,
  type EntryRead,
  Ledger,
  type LocatedSlice,
  type MailboxWindow,
  messageIri,
  type NativeIndex,
  NativePresenceRead,
  type PresenceRead,
  revisionIri,
  type Slice,
  scopeIri,
  type WitnessRead,
  witnessIri,
} from "./Ledger.ts";
import { scanMailboxCandidates } from "./mailbox-candidate-scan.ts";
import { mailboxWindow, signedMailboxCarriers } from "./mailbox-window.ts";
import { ENTRY_READ_BYTES, storable } from "./message-carrier.ts";
import { datedPresences, orderedActivity, unchangedActivity } from "./native-activity.ts";
import { type Observation, type Pin, QueryGateway } from "./Query.ts";
import { POLL_INTERVAL, RECONNECT_INTERVAL } from "./timing.ts";

export interface FlureeConfig {
  /** Transaction server origin, e.g. http://127.0.0.1:8095 */
  readonly url: string;
  /** Ledger id, e.g. agent-bus:main */
  readonly ledger: string;
  /** Bearer token for a server that requires authentication. Never logged. */
  readonly token?: string | undefined;
}

const BUS = "https://rawr.ai/ns/agent-bus#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const context = { bus: BUS, xsd: "http://www.w3.org/2001/XMLSchema#" };
const iri = (value: string) => ({ "@type": "@id", "@value": value });

// A concrete subject in EXISTS avoids projecting every predicate. Keep the typed
// IRI binding for @t. A partial subject survives as one unbound OPTIONAL row.
const point = (
  subject: string,
  fields: Record<string, unknown>,
  ...links: Record<string, unknown>[]
) => ({
  values: [["?node"], [[iri(subject)]]],
  where: [
    ["exists", { "@id": subject, "?predicate": "?object" }],
    ["optional", { "@id": "?node", ...fields }, ...links],
  ],
});
/** Agent JSON: a self-describing result envelope that Fluree trims to a byte budget. */
const AGENT_JSON = "application/vnd.fluree.agent+json";
/** Fluree's row budget for raw SPARQL; the bus's own envelope cap applies on top. */
const SPARQL_MAX_BYTES = 49_152;
/** The largest raw SPARQL response read; anything larger is refused unparsed. */
const SPARQL_RESPONSE_BYTES = 256 * 1024;
/** A commit lookup returns at most two short IRIs and the formatter's own metadata. */
const COMMIT_ANSWER_BYTES = 32 * 1024;
/** The largest catalogue query response read; page sizes and caps keep real ones far smaller. */
const JSONLD_RESPONSE_BYTES = 32 * 1024 * 1024;
/**
 * Interrupt each query at its deadline. Fuel tracking on the pinned SPARQL route
 * bypasses the Agent JSON budget. See docs/platforms/fluree.md#query-limits.
 */
const QUERY_TIMEOUT = HISTORY_DEADLINE;

const invalidResponse = () => new LedgerError({ message: "Fluree returned an invalid response." });
const httpFailure = (status: number) =>
  new LedgerError({ message: `Fluree request failed (HTTP ${status}).` });

const Exists = Schema.Struct({ exists: Schema.Boolean });
const apiFor = (config: FlureeConfig) => `${config.url.replace(/\/$/, "")}/v1/fluree`;
// Fetch reads RequestInit at execution time, including after a layer has opened. Bind this
// policy to every request from the provider, rather than the fiber which happened to open it.
const noRedirects = (base: HttpClient.HttpClient) =>
  HttpClient.transformResponse(base, (effect) =>
    Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (options) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.RequestInit, {
          ...Option.getOrElse(options, () => ({})),
          redirect: "manual",
        })
      )
    )
  );
const withoutEventAuthorization = (base: HttpClient.HttpClient) =>
  HttpClient.mapRequest(base, HttpClientRequest.removeHeader("authorization")).pipe(
    HttpClient.transformResponse((effect) =>
      Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (options) => {
        if (Option.isNone(options) || options.value.headers === undefined) return effect;
        const headers = new Headers(options.value.headers);
        headers.delete("authorization");
        return effect.pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { ...options.value, headers })
        );
      })
    )
  );
const requireSuccess = (response: HttpClientResponse.HttpClientResponse) =>
  response.status >= 200 && response.status < 300
    ? Effect.succeed(response)
    : Effect.fail(httpFailure(response.status));
const successful = (base: HttpClient.HttpClient) =>
  HttpClient.transformResponse(base, Effect.flatMap(requireSuccess));
const authenticated = (base: HttpClient.HttpClient, config: FlureeConfig) =>
  config.token === undefined
    ? base
    : HttpClient.mapRequest(base, HttpClientRequest.bearerToken(config.token));

/** Pre-open observation only: an error, unknown response or unauthorized caller never means absent. */
export const flureeLedgerExists = (config: FlureeConfig) =>
  Effect.gen(function* () {
    const client = authenticated(noRedirects(yield* HttpClient.HttpClient), config);
    const response = yield* HttpClient.withScope(client).execute(
      HttpClientRequest.get(`${apiFor(config)}/exists/${encodeURIComponent(config.ledger)}`)
    );
    if (response.status < 200 || response.status >= 300) return yield* httpFailure(response.status);
    const value = yield* response.json;
    return (yield* Schema.decodeUnknownEffect(Exists)(value)).exists;
  }).pipe(
    Effect.mapError((error) => (error instanceof LedgerError ? error : invalidResponse())),
    Effect.scoped,
    Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: () => Effect.fail(invalidResponse()) })
  );
const Info = Schema.Struct({
  // A newly created ledger has no commits until the first configuration write.
  ledger: Schema.Struct({
    t: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    "index-t": Schema.optionalKey(Schema.Unknown),
  }),
  t: Schema.optionalKey(Schema.Unknown),
  commitId: Schema.optionalKey(Schema.Unknown),
  indexId: Schema.optionalKey(Schema.Unknown),
});
const isNativeCid = (value: unknown): value is string =>
  typeof value === "string" && /^b[a-z2-7]{1,127}$/.test(value);
const Commit = Schema.Struct({ id: Schema.String });
const NativeCommit = Schema.Struct({
  id: Schema.String,
  t: Schema.Int,
  parents: Schema.optionalKey(Schema.Array(Schema.String)),
});
const Tip = Schema.Struct({
  commits: Schema.Tuple([Schema.Struct({ t: Schema.Int, commit_id: Schema.String })]),
});
const Rows = Schema.Array(
  Schema.Tuple([Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))])
);
const CandidateRow = Schema.Tuple([Schema.String, Schema.Int, Schema.Boolean]);
const CandidateRows = Schema.Array(CandidateRow);
const routingFields = ["id", "from", "to"];
const routeValue = [Schema.Unknown, Schema.Int, Schema.Boolean, Schema.Unknown] as const;
const RoutingRow = Schema.Tuple([Schema.String, Schema.String, ...routeValue]);
const RoutingRows = Schema.Array(RoutingRow);
const ChangedRows = Schema.Array(Schema.Tuple([Schema.String, Schema.Int]));
const CandidateHistoryRows = Schema.Array(
  Schema.Union([
    Schema.Tuple([
      Schema.String,
      Schema.Literals([RDF_TYPE, "rdf:type", "@type"]),
      Schema.Literals(["bus:Message", `${BUS}Message`]),
      Schema.Int,
      Schema.Boolean,
      Schema.Literal("@id"),
      Schema.Literal(true),
    ]),
    Schema.Tuple([
      Schema.String,
      Schema.Literals(routingFields.flatMap((field) => [`bus:${field}`, `${BUS}${field}`])),
      ...routeValue,
      Schema.Literal(false),
    ]),
  ])
);
const byCarrierPosition = (
  a: LocatedSlice["entries"][number],
  b: LocatedSlice["entries"][number]
) => a.end - b.end || (a.message.id < b.message.id ? -1 : a.message.id > b.message.id ? 1 : 0);
const PointerRows = Schema.Array(Schema.Tuple([Schema.String]));
const WitnessRows = Schema.Array(
  Schema.Tuple([
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
    Schema.String,
  ])
);
const UpdateResponse = Schema.Struct({ t: Schema.Int });
const Commits = Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)));
const CommitAnswer = Schema.Struct({
  t: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  rowCount: Schema.Int,
  hasMore: Schema.Literal(false),
  schema: Schema.Record(Schema.String, Schema.Unknown),
  rows: Schema.Array(Schema.Struct({ "?commit": Schema.String })),
});
const AgentJson = Schema.Struct({
  // A column whose values have several datatypes lists them all.
  schema: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)]))
  ),
  rows: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  t: Schema.Number,
  hasMore: Schema.optionalKey(Schema.Boolean),
});

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  value === undefined ? {} : { [key]: value };

/**
 * The graph projection of a message. `bus:json` keeps the exact encoded
 * message, which is what the bus reads back; the other predicates exist so the
 * ledger can be queried, searched and joined (replies link to the message they
 * answer).
 */
export const toNode = (message: Message, json: string) => ({
  "@context": context,
  "@id": messageIri(message.id),
  "@type": message.kind === "presence" ? "bus:Presence" : "bus:Message",
  "bus:id": message.id,
  "bus:ts": { "@value": message.ts, "@type": "xsd:dateTime" },
  "bus:from": message.from,
  "bus:to": [...message.to],
  "bus:body": message.body,
  "bus:json": json,
  ...optional("bus:subject", message.subject),
  ...optional(
    "bus:replyTo",
    message.replyTo === undefined ? undefined : { "@id": messageIri(message.replyTo) }
  ),
  ...optional("bus:host", message.origin?.host),
  ...optional("bus:cwd", message.origin?.cwd),
  ...optional("bus:repo", message.origin?.repo),
  ...optional("bus:branch", message.origin?.branch),
  ...optional("bus:runtime", message.presence?.runtime),
  ...optional("bus:status", message.presence?.status),
});

const stringAsLiteral = (value: unknown) =>
  typeof value === "string" ? { "@value": value, "@type": "xsd:string" } : value;

/** Conditional INSERT templates treat bare object strings beginning with '?' as variables. */
const toGuardedNode = (message: Message, json: string) => {
  const { "@context": _, "@id": id, "@type": type, ...properties } = toNode(message, json);
  return {
    "@id": id,
    "@type": type,
    ...Object.fromEntries(
      Object.entries(properties).map(([property, value]) => [
        property,
        Array.isArray(value) ? value.map(stringAsLiteral) : stringAsLiteral(value),
      ])
    ),
  };
};

/**
 * Inline full-text scoring over message bodies and subjects. Declared in the
 * ledger's config graph before any message is written, so no reindex is needed.
 */
const fullTextConfig = (ledger: string) => ({
  "@context": { ...context, f: "https://ns.flur.ee/db#" },
  insert: {
    "@graph": [
      ownershipEra,
      {
        "@id": `urn:fluree:${ledger}:config:ledger`,
        "@type": "f:LedgerConfig",
        "@graph": `urn:fluree:${ledger}#config`,
        "f:fullTextDefaults": {
          "@type": "f:FullTextDefaults",
          "f:defaultLanguage": "en",
          "f:property": [
            { "@type": "f:FullTextProperty", "f:target": { "@id": "bus:body" } },
            { "@type": "f:FullTextProperty", "f:target": { "@id": "bus:subject" } },
          ],
        },
      },
    ],
  },
});

export type FlureeCreation =
  | { readonly status: "CREATED"; readonly cut: Pin }
  | { readonly status: "CONFLICT" | "UNKNOWN" };
const CreationReceipt = Schema.Struct({
  ledger_id: Schema.String,
  t: Schema.Int,
  commit: Schema.Struct({ hash: Schema.String }),
});

/**
 * Dispatch once after the caller durably consumes its creation grant. The caller excludes other
 * writers until it opens this incarnation. At t=0 there is no commit CID to identify a replacement.
 */
export const createFlureeLedgerOnce = (
  config: FlureeConfig
): Effect.Effect<FlureeCreation, never, HttpClient.HttpClient> => {
  const unknown = { status: "UNKNOWN" } as const;
  return Effect.gen(function* () {
    const client = HttpClient.withScope(
      authenticated(noRedirects(yield* HttpClient.HttpClient), config)
    );
    const post = (path: string, body: unknown) =>
      client.execute(
        HttpClientRequest.post(apiFor(config) + path).pipe(HttpClientRequest.bodyJsonUnsafe(body))
      );
    const normalized = config.ledger.includes(":") ? config.ledger : config.ledger + ":main";
    const created = yield* post("/create", { ledger: config.ledger });
    if (created.status === 409) return { status: "CONFLICT" } as const;
    if (created.status !== 201) return unknown;
    const zero = yield* Schema.decodeUnknownEffect(CreationReceipt)(yield* created.json);
    if (zero.ledger_id !== normalized || zero.t !== 0 || zero.commit.hash !== "") return unknown;
    const updated = yield* post(
      "/update?ledger=" + encodeURIComponent(normalized),
      fullTextConfig(normalized)
    );
    if (updated.status !== 200) return unknown;
    const first = yield* Schema.decodeUnknownEffect(CreationReceipt)(yield* updated.json);
    if (first.ledger_id !== normalized || first.t !== 1 || !first.commit.hash) return unknown;
    const cut: Pin = { head: 1, incarnation: first.commit.hash };
    return yield* Effect.gen(function* () {
      const ledger = yield* Ledger;
      if (
        ledger.instance !== cut.incarnation ||
        (yield* ledger.ownershipEraAt(cut)) !== 1 ||
        (yield* ledger.end) !== 1
      )
        return unknown;
      return { status: "CREATED", cut } as const;
    }).pipe(Effect.provide(layerFluree({ ...config, ledger: normalized }, { existingOnly: true })));
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: () => Effect.succeed(unknown) }),
    Effect.catch(() => Effect.succeed(unknown))
  );
};

/**
 * A ledger on one Fluree transaction server, shared over HTTP by every bus
 * process; the server serializes writers. Each message is one commit, and a
 * cursor is the last commit `t` read. The server's event stream only wakes
 * readers: reading from the cursor decides what is delivered.
 */
export const layerFluree = (
  config: FlureeConfig,
  options?: {
    readonly existingOnly?: boolean;
    readonly requestSummary?: RequestSummary;
    /** Lower the mailbox carrier response limit for a constrained reader; never raises the ceiling. */
    readonly mailboxHistoryBytes?: number;
    /** Only on a ledger where every historical endpoint grants the same unrestricted access. */
    readonly unfilteredHistory?: boolean;
    /** Only on a dedicated default graph with stable, unfiltered commits and no inference. */
    readonly reuseUnchangedNativeActivity?: boolean;
  }
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const base = noRedirects(yield* HttpClient.HttpClient);
      const summary = options?.requestSummary;
      const unfiltered = options?.unfilteredHistory === true;
      const provider = authenticated(base, config);
      const eventsProvider = withoutEventAuthorization(base);
      const client = HttpClient.withScope(successful(provider));
      const eventsClient = HttpClient.withScope(successful(eventsProvider));
      const plainClient = HttpClient.withScope(provider);
      const plainEventsClient = HttpClient.withScope(eventsProvider);
      const execute = (
        operation: RequestKind,
        request: HttpClientRequest.HttpClientRequest,
        cut?: number
      ) => {
        const events = operation === "events_open";
        if (summary === undefined) {
          return (events ? eventsClient : client).execute(request);
        }
        const response = (events ? plainEventsClient : plainClient).execute(request);
        return summary.observe(operation, cut, response).pipe(Effect.flatMap(requireSuccess));
      };
      const api = apiFor(config);
      const ledger = encodeURIComponent(config.ledger);

      /** Upstream bodies and transport details are never safe tool error messages. */
      const send = (
        operation: RequestKind,
        request: HttpClientRequest.HttpClientRequest,
        cut?: number
      ) =>
        Effect.gen(function* () {
          const response = yield* execute(operation, request, cut);
          return yield* response.json;
        }).pipe(
          Effect.catchTag("HttpClientError", (error) =>
            Effect.fail(
              error.reason._tag === "DecodeError"
                ? invalidResponse()
                : new LedgerError({ message: "Fluree could not complete the request." })
            )
          ),
          Effect.scoped
        );

      const capacity = (bytes: number) =>
        new LedgerError({
          message: `Fluree's response exceeded ${bytes} bytes; narrow the query.`,
        });
      const decodeJsonBody = (bytes: ArrayBuffer | Uint8Array) =>
        Effect.try({
          try: (): unknown => JSON.parse(new TextDecoder().decode(bytes)),
          catch: invalidResponse,
        });
      /**
       * A pinned query: at most `maxBytes` of response are read, and the request
       * is interrupted after QUERY_TIMEOUT. Upstream error bodies are never read. As in
       * `guardedSend`, the request belongs to this call's scope, so an early refusal, an
       * over-bound body or a timeout closes the connection instead of leaving the body flowing.
       */
      const sendBounded = (
        operation: RequestKind,
        request: HttpClientRequest.HttpClientRequest,
        maxBytes: number,
        overflow?: LedgerError,
        cut?: number,
        inspectBody?: (bytes: Uint8Array) => void
      ) =>
        Effect.gen(function* () {
          const response = yield* execute(operation, request, cut);
          const chunks = yield* response.stream.pipe(
            Stream.runFoldEffect(
              () => ({ parts: [] as Array<Uint8Array>, size: 0 }),
              (acc, chunk) => {
                acc.parts.push(chunk);
                acc.size += chunk.length;
                return acc.size > maxBytes
                  ? Effect.fail(overflow ?? capacity(maxBytes))
                  : Effect.succeed(acc);
              }
            )
          );
          const bytes = Buffer.concat(chunks.parts);
          const value = yield* decodeJsonBody(bytes);
          inspectBody?.(bytes);
          return value;
        }).pipe(
          Effect.catchTag("HttpClientError", () =>
            Effect.fail(new LedgerError({ message: "Fluree could not complete the request." }))
          ),
          Effect.scoped,
          Effect.timeoutOrElse({
            duration: QUERY_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new LedgerError({
                  message: `The query did not finish within ${QUERY_TIMEOUT}; narrow it.`,
                })
              ),
          })
        );

      const decode =
        <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
        (value: unknown) =>
          Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(invalidResponse));

      const postJson = (path: string, body: unknown) =>
        send(
          "write",
          HttpClientRequest.post(`${api}${path}`).pipe(HttpClientRequest.bodyJsonUnsafe(body))
        );

      const query = (operation: RequestKind, cut: number, body: Record<string, unknown>) =>
        send(
          operation,
          HttpClientRequest.post(`${api}/query`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ "@context": context, from: config.ledger, ...body })
          ),
          cut
        );

      const ensureLedger = Effect.gen(function* () {
        if (yield* flureeLedgerExists(config)) return;
        const created = yield* postJson("/create", { ledger: config.ledger }).pipe(
          Effect.as(true),
          // Another process created it first; that process writes the config.
          Effect.catchIf(
            (error) => error.message === httpFailure(409).message,
            () => Effect.succeed(false)
          )
        );
        if (created) yield* writeConfig;
      });

      const writeConfig = postJson(`/update?ledger=${ledger}`, fullTextConfig(config.ledger));

      const observedTip = (value: unknown) =>
        decode(Info)(value).pipe(
          Effect.map((info) => {
            const head = info.ledger.t;
            const through = info.ledger["index-t"];
            summary?.hints(head, through);
            return {
              head,
              nativeCommit:
                info.t === head && isNativeCid(info.commitId) ? info.commitId : undefined,
              nativeIndex:
                unfiltered &&
                typeof through === "number" &&
                Number.isSafeInteger(through) &&
                through >= 1 &&
                through <= head &&
                isNativeCid(info.indexId)
                  ? ({ through, id: info.indexId } satisfies NativeIndex)
                  : undefined,
            };
          })
        );
      const end = send("info", HttpClientRequest.get(`${api}/info/${ledger}`)).pipe(
        Effect.flatMap(observedTip),
        Effect.map(({ head }) => head),
        Effect.withSpan("Ledger.end")
      );

      if (options?.existingOnly !== true) {
        yield* ensureLedger;
        // A creator that stopped before writing the config leaves an empty ledger; finish it.
        if ((yield* end) === 0) yield* writeConfig;
      }
      // The first commit's id names this incarnation of the ledger.
      const incarnation = send(
        "show",
        HttpClientRequest.get(`${api}/show/${ledger}?commit=${encodeURIComponent("t:1")}`)
      ).pipe(
        Effect.flatMap(decode(Commit)),
        Effect.map((commit) => commit.id)
      );
      const instance = yield* incarnation;

      const encode = Schema.encodeEffect(MessageJson);
      const decodeMessage = (text: string, t: number) =>
        Schema.decodeUnknownEffect(MessageJson)(text).pipe(
          Effect.mapError(
            () => new LedgerError({ message: `A ledger entry at t=${t} could not be decoded.` })
          )
        );
      const pinned = (t: number) => `${api}/query/${encodeURIComponent(`${config.ledger}@t:${t}`)}`;

      // Unlike the general-purpose sender, every guarded request owns its transport until its
      // body is consumed or the enclosing scope is interrupted. Errors never expose upstream data.
      const guardedSend = (
        operation: RequestKind,
        request: HttpClientRequest.HttpClientRequest,
        maxBytes = SPARQL_RESPONSE_BYTES,
        cut?: number
      ) =>
        Effect.gen(function* () {
          const response = yield* execute(operation, request, cut);
          const chunks = yield* response.stream.pipe(
            Stream.runFoldEffect(
              () => ({ parts: [] as Array<Uint8Array>, size: 0 }),
              (acc, chunk) => {
                acc.parts.push(chunk);
                acc.size += chunk.length;
                return acc.size > maxBytes ? Effect.fail(invalidResponse()) : Effect.succeed(acc);
              }
            )
          );
          return yield* Effect.try({
            try: (): unknown => JSON.parse(new TextDecoder().decode(Buffer.concat(chunks.parts))),
            catch: invalidResponse,
          });
        }).pipe(
          Effect.catchTag("HttpClientError", () =>
            Effect.fail(new LedgerError({ message: "Fluree could not complete the request." }))
          ),
          Effect.scoped
        );

      const guardedQuery = (t: number, body: Record<string, unknown>) =>
        guardedSend(
          "guarded_query",
          HttpClientRequest.post(pinned(t)).pipe(
            HttpClientRequest.bodyJsonUnsafe({ "@context": context, ...body })
          ),
          SPARQL_RESPONSE_BYTES,
          t
        );
      const guardedIncarnation = guardedSend(
        "show",
        HttpClientRequest.get(`${api}/show/${ledger}?commit=${encodeURIComponent("t:1")}`)
      ).pipe(
        Effect.flatMap(decode(Commit)),
        Effect.map((commit) => commit.id)
      );
      const guardedTip = guardedSend("info", HttpClientRequest.get(`${api}/info/${ledger}`)).pipe(
        Effect.flatMap(observedTip)
      );
      const guardedHead = guardedTip.pipe(Effect.map(({ head }) => head));
      const validOperation = (id: string) =>
        typeof id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
      const validScopeId = (id: string) =>
        typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
      const validScope = (scope: Designation["scope"]) => {
        switch (scope.kind) {
          case "programme":
            return true;
          case "directory":
            return validScopeId(scope.directory);
          case "concern":
            return validScopeId(scope.directory) && validScopeId(scope.concern);
        }
      };
      const invalidDesignation = () =>
        new LedgerError({ message: "Invalid guarded designation input." });

      /** A witness needs both its revision and its notification at the same cut. */
      const witnessAt = (operation: string, cut: Pin) =>
        Effect.gen(function* () {
          const rawRows = yield* guardedQuery(cut.head, {
            select: [
              "?intent",
              "?revision",
              "?entry",
              "?json",
              "?scope",
              "?record",
              "?revisionEntry",
            ],
            ...point(
              witnessIri(operation),
              {
                "@type": "bus:OrientationWitness",
                "bus:intent": "?intent",
                "bus:revision": "?revision",
                "bus:notification": "?entry",
              },
              {
                "@id": revisionIri(operation),
                "@type": "bus:OrientationRevision",
                "bus:scope": "?scope",
                "bus:record": "?record",
                "bus:notification": "?revisionEntry",
              },
              { "@id": "?entry", "@type": "bus:Message", "bus:json": "?json" }
            ),
          });
          if (!Array.isArray(rawRows)) return yield* invalidResponse();
          if (rawRows.length === 0) return { status: "ABSENT", cut } satisfies WitnessRead;
          const rows = Schema.decodeUnknownOption(WitnessRows)(rawRows);
          const row = Option.isSome(rows) && rows.value.length === 1 ? rows.value[0] : undefined;
          if (row === undefined) return { status: "MALFORMED", cut } satisfies WitnessRead;
          const [intent, revision, entry, json, , , revisionEntry] = row;
          const decoded = yield* Effect.option(Schema.decodeUnknownEffect(MessageJson)(json));
          if (
            revision !== operation ||
            Option.isNone(decoded) ||
            decoded.value.kind !== "message" ||
            !validOperation(decoded.value.id) ||
            decoded.value.id === operation ||
            entry !== messageIri(decoded.value.id) ||
            revisionEntry !== entry
          ) {
            return { status: "MALFORMED", cut } satisfies WitnessRead;
          }
          return {
            status: "FOUND",
            intent,
            revision,
            notification: decoded.value,
            cut,
          } satisfies WitnessRead;
        });

      const bounded = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: QUERY_TIMEOUT,
            orElse: () => Effect.fail(new LedgerError({ message: "Fluree request timed out." })),
          })
        );

      const latestPoint = <A>(read: (cut: Pin) => Effect.Effect<A, LedgerError>) =>
        bounded(
          Effect.gen(function* () {
            const id = yield* guardedIncarnation;
            if (id !== instance) return { status: "UNAVAILABLE" } as const;
            const head = yield* guardedHead;
            const result = yield* read({ head, incarnation: id });
            if ((yield* guardedIncarnation) !== id) return { status: "UNAVAILABLE" } as const;
            return result;
          })
        ).pipe(Effect.catch(() => Effect.succeed({ status: "UNAVAILABLE" } as const)));

      const readWitness = (operation: string) =>
        validOperation(operation)
          ? latestPoint((cut) => witnessAt(operation, cut))
          : Effect.fail(invalidDesignation());

      /** A damaged or multi-valued pointer cannot establish a conflict. */
      const currentAt = (scope: Designation["scope"], cut: Pin) =>
        Effect.gen(function* () {
          const rows = yield* guardedQuery(cut.head, {
            select: ["?current"],
            ...point(scopeIri(scope), { "bus:currentRevision": "?current" }),
          }).pipe(Effect.flatMap(decode(PointerRows)));
          if (rows.length === 0) return { valid: true, current: null } as const;
          const current = rows[0]?.[0];
          if (rows.length !== 1 || current === undefined || !validOperation(current)) {
            return { valid: false } as const;
          }
          return { valid: true, current } as const;
        });

      const designationBody = (input: Designation, json: string) => {
        const subject = scopeIri(input.scope);
        const current = { "@id": subject, "bus:currentRevision": input.expected };
        const target =
          input.expected === null
            ? [
                ["optional", { "@id": subject, "?scopePredicate": "?scopeObject" }],
                ["filter", "(not (bound ?scopeObject))"],
              ]
            : [
                current,
                [
                  "optional",
                  { "@id": subject, "bus:currentRevision": "?otherCurrent" },
                  ["filter", `(!= ?otherCurrent ${JSON.stringify(input.expected)})`],
                ],
                ["filter", "(not (bound ?otherCurrent))"],
              ];
        const fence =
          input.directoryRevision === undefined || input.scope.kind !== "concern"
            ? []
            : [
                {
                  "@id": scopeIri({ kind: "directory", directory: input.scope.directory }),
                  "bus:currentRevision": input.directoryRevision,
                },
                [
                  "optional",
                  {
                    "@id": scopeIri({ kind: "directory", directory: input.scope.directory }),
                    "bus:currentRevision": "?otherDirectory",
                  },
                  ["filter", `(!= ?otherDirectory ${JSON.stringify(input.directoryRevision)})`],
                ],
                ["filter", "(not (bound ?otherDirectory))"],
              ];
        const notification = toGuardedNode(input.notification, json);
        return {
          "@context": context,
          where: [
            ...target,
            ...fence,
            [
              "optional",
              { "@id": witnessIri(input.operation), "?witnessPredicate": "?witnessObject" },
            ],
            ["filter", "(not (bound ?witnessObject))"],
            [
              "optional",
              { "@id": revisionIri(input.operation), "?revisionPredicate": "?revisionObject" },
            ],
            ["filter", "(not (bound ?revisionObject))"],
            [
              "optional",
              { "@id": messageIri(input.notification.id), "?messagePredicate": "?messageObject" },
            ],
            ["filter", "(not (bound ?messageObject))"],
          ],
          ...(input.expected === null ? {} : { delete: current }),
          insert: [
            {
              "@id": subject,
              "bus:scopeKind": input.scope.kind,
              ...(input.scope.kind === "programme"
                ? {}
                : { "bus:directory": input.scope.directory }),
              ...(input.scope.kind === "concern" ? { "bus:concern": input.scope.concern } : {}),
              "bus:currentRevision": input.operation,
            },
            {
              "@id": revisionIri(input.operation),
              "@type": "bus:OrientationRevision",
              "bus:scope": { "@id": subject },
              "bus:record": input.record,
              ...(input.expected === null ? {} : { "bus:supersedes": input.expected }),
              "bus:notification": { "@id": messageIri(input.notification.id) },
            },
            {
              "@id": witnessIri(input.operation),
              "@type": "bus:OrientationWitness",
              "bus:intent": input.intent,
              "bus:revision": input.operation,
              "bus:notification": { "@id": messageIri(input.notification.id) },
            },
            notification,
          ],
        };
      };

      const witnessOutcome = (witness: WitnessRead, intent: string): DesignationResult => {
        if (witness.status !== "FOUND") return { status: "UNKNOWN" };
        if (witness.intent !== intent) return { status: "IDENTITY_MISMATCH", cut: witness.cut };
        return {
          status: "APPLIED",
          revision: witness.revision,
          notification: witness.notification,
          cut: witness.cut,
        };
      };

      const designate = (input: Designation) =>
        Effect.gen(function* () {
          if (
            !validScope(input.scope) ||
            !validOperation(input.operation) ||
            typeof input.intent !== "string" ||
            typeof input.record !== "string" ||
            (input.expected !== null && !validOperation(input.expected)) ||
            input.expected === input.operation ||
            (input.directoryRevision !== undefined &&
              (input.scope.kind !== "concern" || !validOperation(input.directoryRevision))) ||
            input.notification.kind !== "message" ||
            !validOperation(input.notification.id) ||
            input.notification.id === input.operation
          )
            return yield* invalidDesignation();
          // Checked before the send, where a failure is still definite; after it, only UNKNOWN.
          yield* storable(input.notification);
          const json = yield* encode(input.notification).pipe(Effect.mapError(invalidDesignation));
          const update = guardedSend(
            "write",
            HttpClientRequest.post(`${api}/update?ledger=${ledger}`).pipe(
              HttpClientRequest.bodyJsonUnsafe(designationBody(input, json))
            )
          ).pipe(Effect.flatMap(decode(UpdateResponse)));
          // A failed or undecodable response says nothing about whether Fluree committed.
          const response = yield* Effect.option(bounded(update));
          if (Option.isNone(response) || response.value.t < 1) {
            return witnessOutcome(yield* readWitness(input.operation), input.intent);
          }
          return yield* bounded(
            Effect.gen(function* () {
              const id = yield* guardedIncarnation;
              if (id !== instance) return { status: "UNKNOWN" } satisfies DesignationResult;
              const cut = { head: response.value.t, incarnation: id };
              const witness = yield* witnessAt(input.operation, cut);
              let outcome = witnessOutcome(witness, input.intent);
              if (witness.status === "ABSENT") {
                const current = yield* currentAt(input.scope, cut);
                if (current.valid && current.current !== input.expected) {
                  outcome = { status: "CONFLICT", current: current.current, cut };
                }
              }
              if ((yield* guardedIncarnation) !== id)
                return { status: "UNKNOWN" } satisfies DesignationResult;
              return outcome;
            })
          ).pipe(
            Effect.catch(() => Effect.succeed({ status: "UNKNOWN" } satisfies DesignationResult))
          );
        }).pipe(Effect.withSpan("Ledger.designate"));

      const append = Effect.fn("Ledger.append")(function* (message: Message) {
        if (message.kind === "presence") {
          const read = yield* presenceAt();
          const admission = yield* admitEntry(message, read.cut, true);
          if (admission.status !== "ADMITTED")
            return yield* new LedgerError({
              message: "The presence append could not be confirmed.",
            });
          return;
        }
        yield* storable(message);
        const json = yield* encode(message).pipe(
          Effect.mapError(
            () => new LedgerError({ message: "The ledger entry could not be encoded." })
          )
        );
        yield* postJson(`/insert?ledger=${ledger}`, toNode(message, json));
      });

      const read = Effect.fn("Ledger.read")(function* (from: number) {
        const head = yield* end;
        if (from > head) {
          return yield* new LedgerError({
            message: `Cursor t=${from} is ahead of ${config.ledger} (t=${head}): the ledger was restored from an earlier copy, or the cursor was edited. A plain rejoin keeps this cursor; a rejoin with replay restarts it at 0, delivering all the address's past mail again.`,
          });
        }
        const entries = [];
        // Limit the commit range. Multiple entries can still share a transaction.
        for (let start = from + 1; start <= head; start += READ_WINDOW) {
          const stop = Math.min(head, start + READ_WINDOW - 1);
          const rows = yield* query("message_history", start, {
            from: `${config.ledger}@t:${start}`,
            to: `${config.ledger}@t:${stop}`,
            select: ["?json", "?t"],
            where: assertions("json"),
            orderBy: "?t",
          }).pipe(Effect.flatMap(decode(Rows)));
          for (const [text, t] of rows) {
            const message = yield* decodeMessage(text, t);
            entries.push({ message, end: t });
          }
        }
        return { entries, next: head } satisfies Slice;
      });

      const nativeIndexes = new WeakMap<Pin, { acquired: NativeIndex; latest: NativeIndex }>();
      const entryCutUnavailable = () =>
        new LedgerError({
          message: "The entry snapshot is unavailable or the ledger was replaced.",
        });
      const validEntryCut = (from: number, cut: Pin) =>
        cut.incarnation === instance &&
        Number.isSafeInteger(cut.head) &&
        Number.isSafeInteger(from) &&
        from >= 0 &&
        from <= cut.head;
      const checkEntryCut = (from: number, cut: Pin) => {
        if (!validEntryCut(from, cut)) return Effect.fail(entryCutUnavailable());
        return Effect.gen(function* () {
          if ((yield* guardedIncarnation) !== instance) return yield* entryCutUnavailable();
          const { head, nativeIndex } = yield* guardedTip;
          if (head < cut.head) return yield* entryCutUnavailable();
          const recorded = nativeIndexes.get(cut);
          if (recorded === undefined) return;
          const prior = recorded.latest;
          if (
            nativeIndex === undefined ||
            nativeIndex.through < prior.through ||
            (nativeIndex.through === prior.through && nativeIndex.id !== prior.id)
          ) {
            nativeIndexes.delete(cut);
          } else {
            recorded.latest = nativeIndex;
          }
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              nativeIndexes.delete(cut);
            })
          )
        );
      };

      const entryHistory = (
        kind: HistoryKind,
        start: number,
        stop: number,
        body: Record<string, unknown>,
        bytes = JSONLD_RESPONSE_BYTES,
        overflow?: LedgerError
      ) =>
        sendBounded(
          kind,
          HttpClientRequest.post(`${api}/query`).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              "@context": context,
              from: `${config.ledger}@t:${start}`,
              to: `${config.ledger}@t:${stop}`,
              ...body,
            })
          ),
          bytes,
          overflow,
          start
        );

      // The single Codex sweep can skip old hints. Losing this watermark only repeats a check.
      let hintedThrough = 0;
      const recentRecipients = Effect.gen(function* () {
        const head = yield* guardedHead;
        if (head <= hintedThrough) {
          hintedThrough = head;
          return [];
        }
        const start = Math.max(hintedThrough + 1, head - 63);
        const rows = yield* entryHistory(
          "recent_recipients",
          start,
          head,
          {
            select: ["?to", "?t"],
            where: assertions("to"),
            orderBy: [["desc", "?t"]],
            limit: 512,
          },
          65536
        ).pipe(Effect.flatMap(decode(Schema.Array(Schema.Tuple([Schema.String, Schema.Int])))));
        hintedThrough = head;
        return rows.filter(([, t]) => t >= start && t <= head).map(([to]) => to);
      });

      const witnesses = new WeakMap<Pin, ReadonlyArray<LocatedPresence>>();
      const budget = options?.mailboxHistoryBytes;
      const carrierBytes =
        budget !== undefined && Number.isSafeInteger(budget) && budget > 0
          ? Math.min(budget, JSONLD_RESPONSE_BYTES)
          : JSONLD_RESPONSE_BYTES;
      const carrierOverflow = capacity(carrierBytes);
      const readAt = (from: number, cut: Pin, signed = false) =>
        bounded(
          Effect.gen(function* () {
            yield* checkEntryCut(from, cut);
            const entries: Array<LocatedSlice["entries"][number]> = [];
            let borrowed = false;
            let assertionsOnly = signed && unfiltered && from < cut.head;
            const carriers = historyWindows(
              cut.head,
              READ_WINDOW,
              unfiltered,
              (start, stop, wide) => {
                const history = (body: Record<string, unknown>) =>
                  entryHistory("carriers", start, stop, body, carrierBytes, carrierOverflow);
                const unsigned = mailboxWindow(
                  start,
                  stop,
                  history,
                  carrierOverflow,
                  wide
                    ? undefined
                    : (subjects) => {
                        borrowed = true;
                        const warm = witnesses.get(cut);
                        if (warm !== undefined) return Effect.succeed(warm);
                        // A caller may supply an independently reconstructed pin. Use the same
                        // validated presence read at that cut, restricted to the known subjects.
                        return query("presence_witness", cut.head, {
                          from: `${config.ledger}@t:${cut.head}`,
                          ...PRESENCE_NODES,
                          values: [
                            ["?m"],
                            subjects.map((subject) => [{ "@value": subject, "@type": "@id" }]),
                          ],
                        }).pipe(Effect.flatMap((response) => presencesOf(response, cut.head)));
                      },
                  decodeMessage
                );
                if (!assertionsOnly) return unsigned;
                // Signed evidence can prove the slice only while every range is covered.
                // Only the unsigned scan can borrow presence or read the inventory and remainder.
                return history(signedCarriers).pipe(
                  Effect.flatMap((raw) => signedMailboxCarriers(raw, start, stop, decodeMessage)),
                  Effect.map((window) => {
                    assertionsOnly = window.assertionsOnly;
                    return window.entries;
                  }),
                  Effect.catchIf(
                    (error) => error === carrierOverflow,
                    () => {
                      assertionsOnly = false;
                      return unsigned;
                    }
                  )
                );
              },
              (row) => row.end,
              carrierOverflow,
              invalidResponse
            );
            for (let start = from + 1; start <= cut.head; start += READ_WINDOW) {
              const window = yield* carriers(start, Math.min(cut.head, start + READ_WINDOW - 1));
              for (const entry of window) entries.push(entry);
            }
            yield* checkEntryCut(from, cut);
            entries.sort(byCarrierPosition);
            return {
              entries,
              next: cut.head,
              ...(borrowed ? { borrowedPresence: true as const } : {}),
              ...(assertionsOnly ? { assertionsOnly: true as const } : {}),
            } satisfies LocatedSlice;
          })
        ).pipe(Effect.withSpan("Ledger.readAt"));

      const routeOverflow = capacity(JSONLD_RESPONSE_BYTES);
      const routes = (
        kind: "candidate_routes" | "targeted_routes",
        start: number,
        stop: number,
        subjects?: ReadonlyArray<string>
      ) =>
        entryHistory(
          kind,
          start,
          stop,
          {
            ...routingEvents,
            ...(subjects === undefined
              ? {}
              : { values: [["?m"], subjects.map((subject) => [iri(subject)])] }),
          },
          JSONLD_RESPONSE_BYTES,
          routeOverflow
        ).pipe(Effect.flatMap(decode(RoutingRows)));
      const mailboxRouteSubjectsAt = (from: number, cut: Pin) =>
        bounded(
          Effect.gen(function* () {
            if (cut.head <= from || cut.head - from > READ_WINDOW) return undefined;
            yield* checkEntryCut(from, cut);
            const changed = yield* entryHistory(
              "route_changes",
              from + 1,
              cut.head,
              changedRoutes,
              JSONLD_RESPONSE_BYTES,
              routeOverflow
            ).pipe(
              Effect.flatMap(decode(ChangedRows)),
              Effect.catchIf(
                (error) => error === routeOverflow,
                () => Effect.succeed(undefined)
              )
            );
            if (changed === undefined) return undefined;
            if (changed.some(([, t]) => t <= from || t > cut.head)) return yield* invalidResponse();
            yield* checkEntryCut(from, cut);
            return [...new Set(changed.map(([subject]) => subject))];
          })
        ).pipe(Effect.withSpan("Ledger.mailboxRouteSubjectsAt"));
      const decodeCandidateEvents = (raw: unknown, start: number, stop: number) =>
        Effect.gen(function* () {
          const rows = yield* decode(CandidateHistoryRows)(raw);
          const typed: Array<typeof CandidateRow.Type> = [];
          const routing: Array<typeof RoutingRow.Type> = [];
          for (const [subject, predicate, value, t, asserted, datatype, isType] of rows) {
            if (t < start || t > stop) return yield* invalidResponse();
            if (isType === true) typed.push([subject, t, asserted]);
            else routing.push([subject, predicate, value, t, asserted, datatype]);
          }
          return { typed, routing };
        });
      const mailboxWindowAt = (from: number, cut: Pin, guardAfter?: number) =>
        bounded(
          Effect.gen(function* () {
            if (!validEntryCut(from, cut)) return yield* entryCutUnavailable();
            if (
              guardAfter !== undefined &&
              (!Number.isSafeInteger(guardAfter) || guardAfter < from || guardAfter > cut.head)
            ) {
              return yield* new LedgerError({
                message: "The mailbox route guard is out of range.",
              });
            }
            const { head } = cut;
            if (head === from || head - from > READ_WINDOW) return undefined;
            const start = from + 1;
            yield* checkEntryCut(from, cut);
            const raw = yield* entryHistory(
              "candidate_events",
              start,
              head,
              mailboxEvents(guardAfter),
              carrierBytes,
              carrierOverflow
            ).pipe(
              Effect.catchIf(
                (error) => error === carrierOverflow,
                () => Effect.succeed(undefined)
              )
            );
            if (raw === undefined) {
              yield* checkEntryCut(from, cut);
              return undefined;
            }
            if (!Array.isArray(raw)) return yield* invalidResponse();
            const carrierRows: unknown[] = [];
            const eventRows: unknown[] = [];
            const changed = new Set<string>();
            for (const row of raw) {
              if (!Array.isArray(row) || row.length !== (guardAfter === undefined ? 8 : 9))
                return yield* invalidResponse();
              const [subject, predicate, value, t, asserted, datatype, isType, json, guardSubject] =
                row;
              if (guardAfter !== undefined && guardSubject !== null) {
                if (
                  typeof guardSubject !== "string" ||
                  !Number.isSafeInteger(t) ||
                  t <= guardAfter ||
                  t > head ||
                  [subject, predicate, value, asserted, datatype, isType, json].some(
                    (column) => column !== null
                  )
                ) {
                  return yield* invalidResponse();
                }
                changed.add(guardSubject);
              } else if (predicate === null) {
                if (value !== null || datatype !== null || isType !== null)
                  return yield* invalidResponse();
                carrierRows.push([subject, json, t, asserted]);
              } else {
                if (json !== null) return yield* invalidResponse();
                eventRows.push(row.slice(0, 7));
              }
            }
            const carriers = yield* signedMailboxCarriers(carrierRows, start, head, decodeMessage);
            const events = yield* decodeCandidateEvents(eventRows, start, head);
            const candidates = yield* scanMailboxCandidates(
              from,
              head,
              READ_WINDOW,
              () => Effect.succeed(events.typed),
              () => Effect.succeed(events.routing),
              routeOverflow,
              invalidResponse
            );
            yield* checkEntryCut(from, cut);
            return {
              carriers: {
                entries: carriers.entries.sort(byCarrierPosition),
                next: head,
                ...(carriers.assertionsOnly ? { assertionsOnly: true as const } : {}),
              },
              candidates,
              ...(guardAfter === undefined ? {} : { changed: [...changed] }),
            } satisfies MailboxWindow;
          })
        ).pipe(Effect.withSpan("Ledger.mailboxWindowAt"));
      // In one window the two branches have identical time and visibility bounds.
      const combinedWindow = (start: number, stop: number) =>
        entryHistory(
          "candidate_events",
          start,
          stop,
          candidateEvents,
          JSONLD_RESPONSE_BYTES,
          routeOverflow
        ).pipe(Effect.flatMap((raw) => decodeCandidateEvents(raw, start, stop)));
      const mailboxCandidatesAt = (from: number, cut: Pin) =>
        bounded(
          Effect.gen(function* () {
            yield* checkEntryCut(from, cut);
            const { head } = cut;
            // Only a capacity error permits a retry with separate projections.
            const combined =
              head > from && head - from <= READ_WINDOW
                ? yield* combinedWindow(from + 1, head).pipe(
                    Effect.catchIf(
                      (error) => error === routeOverflow,
                      () => Effect.succeed(undefined)
                    )
                  )
                : undefined;
            const types = historyWindows(
              head,
              READ_WINDOW,
              unfiltered,
              (start, stop) =>
                entryHistory(
                  "candidate_types",
                  start,
                  stop,
                  messageTypes,
                  JSONLD_RESPONSE_BYTES,
                  routeOverflow
                ).pipe(Effect.flatMap(decode(CandidateRows))),
              (row) => row[1],
              routeOverflow,
              invalidResponse
            );
            const broad = historyWindows(
              head,
              READ_WINDOW,
              unfiltered,
              (start, stop) => routes("candidate_routes", start, stop),
              (row) => row[3],
              routeOverflow,
              invalidResponse
            );
            const candidates = yield* scanMailboxCandidates(
              from,
              head,
              READ_WINDOW,
              combined ? () => Effect.succeed(combined.typed) : types,
              combined
                ? () => Effect.succeed(combined.routing)
                : (start, stop, subjects) =>
                    subjects === undefined
                      ? broad(start, stop)
                      : routes("targeted_routes", start, stop, subjects),
              routeOverflow,
              invalidResponse
            );
            yield* checkEntryCut(from, cut);
            return candidates;
          })
        ).pipe(Effect.withSpan("Ledger.mailboxCandidatesAt"));

      const replaced = () =>
        new LedgerError({
          message:
            "The ledger was replaced while this call read it; nothing was written. Call again.",
        });

      /**
       * Presence at one cut, under the activity log's law (`presencesOf`): every typed presence
       * node must hold one entry and one id that agree, and an entry that holds a session must
       * also be the node its id names, recorded under its own sender. The guard keys on that
       * sender, so a node it could miss, or one the activity relation refuses, fails the read
       * rather than letting an ownership decision rest on a standing that read can't establish.
       */
      const transitions = new WeakMap<Pin, Map<string, Transition>>();
      const nativeCommits = new WeakMap<Pin, string>();
      const activityWitnesses = new WeakMap<Pin, ReadonlyArray<LocatedPresence>>();
      interface NativeActivity {
        readonly commit: string;
        readonly head: number;
        readonly bytes: ArrayBuffer;
        transferable: boolean;
        commands?: Uint8Array;
      }
      let previousPresence: NativeActivity | undefined;
      // A cold read can finish after another address has already admitted the next pair.
      // Use a separate ticket so keeping it never retains a pin's decoded witnesses.
      let latestPresenceRead: { commit: string; ready: Latch.Latch } | undefined;
      const atNativeCommit = (commit: string, body: Record<string, unknown>) =>
        HttpClientRequest.post(
          `${api}/query/${encodeURIComponent(`${config.ledger}@commit:${commit}`)}`
        ).pipe(HttpClientRequest.bodyJsonUnsafe({ "@context": context, ...body }));
      const confirmedPresenceCut = (cut: Pin, commit: string) =>
        sourceCommitAt(cut).pipe(
          Effect.map((actual) => actual === commit),
          Effect.orElseSucceed(() => false)
        );
      const nativePresence = (cut: Pin, commit: string) =>
        Effect.gen(function* () {
          // A cold miss waits only for the first overlapping attempt at this commit.
          // Its scope opens the latch even on failure. Everyone rechecks their own cut.
          const ready = yield* Effect.acquireRelease(Latch.make(), (latch) => latch.open);
          const ticket =
            latestPresenceRead?.commit === commit && !latestPresenceRead.ready.isOpen()
              ? latestPresenceRead
              : { commit, ready };
          latestPresenceRead = ticket;
          if (ticket.ready !== ready && previousPresence?.commit !== commit)
            yield* ticket.ready.await;
          const cached = previousPresence;
          if (cached?.commit === commit && cached.head === cut.head) {
            // presenceAt checks genesis before reading the tip and again after decoding.
            // Inside that pair, independently resolve the observed height on every reuse.
            const shown = yield* Effect.option(showCommit(cut.head));
            if (Option.isSome(shown) && shown.value.id === commit) {
              const response = yield* decodeJsonBody(cached.bytes);
              return Option.some({ response, bytes: cached.bytes, alreadyConfirmed: true, ticket });
            }
          }
          if (
            cached?.transferable &&
            cached.commands !== undefined &&
            cut.head === cached.head + 1
          ) {
            const shown = yield* Effect.option(checkedCommitAt(cut));
            if (Option.isSome(shown) && shown.value.id === commit && previousPresence === cached) {
              const response = yield* decodeJsonBody(cached.bytes);
              if (
                latestPresenceRead === ticket &&
                previousPresence === cached &&
                unchangedActivity(shown.value.raw, cached.commit, response)
              ) {
                // A late command response may populate H only while its original slot owns H.
                previousPresence = { ...cached, head: cut.head, commit };
                return Option.some({
                  response,
                  bytes: cached.bytes,
                  alreadyConfirmed: true,
                  ticket,
                });
              }
            }
          }
          if (latestPresenceRead === ticket && previousPresence === cached)
            previousPresence = undefined;
          const request = atNativeCommit(commit, PRESENCE_NODES);
          // A borrowed witness must fit the activity path's cap in actual response bytes.
          // Effect's JSON decoder uses the same cached buffer, so it does not read the body again.
          return yield* Effect.gen(function* () {
            const response = yield* execute("presence", request, cut.head);
            return {
              response: yield* response.json,
              bytes: yield* response.arrayBuffer,
              alreadyConfirmed: false,
              ticket,
            };
          }).pipe(Effect.scoped, Effect.option);
        });
      const presenceAt = (at?: number) =>
        bounded(
          Effect.gen(function* () {
            const id = yield* guardedIncarnation;
            if (id !== instance) return yield* replaced();
            const { head, nativeCommit, nativeIndex } =
              at === undefined
                ? yield* guardedTip
                : { head: at, nativeCommit: undefined, nativeIndex: undefined };
            const cut = { head, incarnation: id };
            const native =
              nativeCommit !== undefined && (yield* NativePresenceRead)
                ? yield* nativePresence(cut, nativeCommit)
                : Option.none();
            // Both reads are complete or fail. Only the optional retained witness has a byte cap.
            const response = Option.isSome(native)
              ? native.value.response
              : yield* query("presence", head, {
                  from: `${config.ledger}@t:${head}`,
                  ...PRESENCE_NODES,
                });
            const read = yield* presencesOf(response, head);
            const entries = read.map((entry) => entry.message);
            if ((yield* guardedIncarnation) !== id) return yield* replaced();
            witnesses.set(cut, read);
            if (nativeCommit !== undefined) {
              nativeCommits.set(cut, nativeCommit);
              if (nativeIndex !== undefined)
                nativeIndexes.set(cut, { acquired: nativeIndex, latest: nativeIndex });
            }
            const latest = new Map<string, Transition>();
            for (const { t, message } of read) {
              const prior = latest.get(message.from);
              if (prior?.t === t)
                return yield* new LedgerError({
                  message: "Ambiguous address transitions in one ledger commit.",
                });
              latest.set(message.from, { id: message.id, previous: prior?.id ?? null, t });
            }
            transitions.set(cut, latest);
            if (
              nativeCommit !== undefined &&
              Option.isSome(native) &&
              native.value.bytes.byteLength <= JSONLD_RESPONSE_BYTES &&
              (native.value.alreadyConfirmed || (yield* confirmedPresenceCut(cut, nativeCommit)))
            ) {
              activityWitnesses.set(cut, read);
              if (
                !native.value.alreadyConfirmed &&
                latestPresenceRead === native.value.ticket &&
                previousPresence === undefined &&
                read.every(({ message }) => message.kind === "presence")
              ) {
                previousPresence = {
                  commit: nativeCommit,
                  head,
                  bytes: native.value.bytes,
                  transferable:
                    options?.reuseUnchangedNativeActivity === true &&
                    datedPresences(response, head),
                };
              }
            }
            return { entries, cut } satisfies PresenceRead;
          }).pipe(Effect.scoped)
        ).pipe(Effect.withSpan("Ledger.presenceAt"));

      /** The commit of the attempted entry at `head`, if it is there. */
      const attemptAt = (id: string, head: number) =>
        guardedQuery(head, {
          select: "?t",
          where: { "@id": messageIri(id), "bus:json": { "@value": "?json", "@t": "?t" } },
        }).pipe(Effect.flatMap(decode(Commits)));

      /**
       * The predecessor slot remains empty through sends; a presence consumes it atomically.
       * Read the result from the attempted entry, not the HTTP response. Fails only before sending.
       */
      const admitEntry = (entry: Message, basis: Pin, appendLegacy: boolean) =>
        Effect.gen(function* () {
          if (!appendLegacy && !validOperation(entry.id)) {
            return yield* new LedgerError({ message: "Invalid guarded entry id." });
          }
          yield* storable(entry);
          const json = yield* encode(entry).pipe(
            Effect.mapError(
              () => new LedgerError({ message: "The ledger entry could not be encoded." })
            )
          );
          const node = toGuardedNode(entry, json);
          // Narrows, without closing, the window in which a replaced ledger takes the insert.
          if ((yield* bounded(guardedIncarnation)) !== basis.incarnation) return yield* replaced();
          const slot = yield* ownership.prepare(entry.from, basis);
          const before = yield* bounded(guardedHead);
          if (before < basis.head) return yield* replaced();
          const current = { head: before, incarnation: basis.incarnation };
          const ready =
            before === basis.head ||
            Option.contains(yield* Effect.option(ownership.prepare(entry.from, current)), slot);
          const update = guardedSend(
            "write",
            HttpClientRequest.post(`${api}/update?ledger=${ledger}`).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                "@context": context,
                where: [
                  ...vacantSuccessor(slot),
                  ["optional", { "@id": messageIri(entry.id), "?predicate": "?object" }],
                  ["filter", "(not (bound ?object))"],
                ],
                insert:
                  entry.kind === "presence"
                    ? [{ ...node, ...predecessor(slot) }, successor(slot, entry.id)]
                    : node,
              })
            )
          ).pipe(Effect.flatMap(decode(UpdateResponse)));
          // A failed or undecodable response says nothing about whether Fluree committed.
          const response = ready ? yield* Effect.option(bounded(update)) : Option.none();
          return yield* bounded(
            Effect.gen(function* () {
              const id = yield* guardedIncarnation;
              if (id !== basis.incarnation) return { status: "UNKNOWN" } satisfies Admission;
              const acknowledged =
                Option.isSome(response) && response.value.t >= before && response.value.t > 0;
              const answered = acknowledged || !ready;
              const head = !ready ? before : acknowledged ? response.value.t : yield* guardedHead;
              let commits: ReadonlyArray<number>;
              if (entry.kind === "presence") {
                const stored = yield* mailbox.knownEntry(
                  entry,
                  json,
                  { head, incarnation: id },
                  { slot, after: basis.head }
                );
                if (stored.status === "MALFORMED") return { status: "UNKNOWN" } satisfies Admission;
                if (stored.status === "DIFFERENT") {
                  return { status: "REFUSED", cut: { head, incarnation: id } } satisfies Admission;
                }
                commits = stored.status === "SAME" ? [stored.t] : [];
              } else commits = yield* attemptAt(entry.id, head);
              if ((yield* guardedIncarnation) !== id)
                return { status: "UNKNOWN" } satisfies Admission;
              const commit = commits[0];
              // Only this request's own commit admits it, which lies past the basis: an entry with
              // the id at or before the basis, or at a commit other than the answered one,
              // refused this insert.
              const own =
                commit !== undefined && commit > basis.head && (!answered || commit === head);
              if (commits.length === 1 && commit !== undefined && own) {
                return {
                  status: "ADMITTED",
                  cut: { head: commit, incarnation: id },
                } satisfies Admission;
              }
              if (answered || (commit !== undefined && commit <= basis.head)) {
                return { status: "REFUSED", cut: { head, incarnation: id } } satisfies Admission;
              }
              return { status: "UNKNOWN" } satisfies Admission;
            })
          ).pipe(Effect.catch(() => Effect.succeed({ status: "UNKNOWN" } satisfies Admission)));
        }).pipe(Effect.withSpan("Ledger.admit"));

      // Each (re)connection wakes readers once, since commits may have landed while disconnected.
      const events = HttpClientResponse.stream(
        // The event stream needs no Authorization header; strip it even from ambient options.
        execute("events_open", HttpClientRequest.get(`${api}/events?ledger=${ledger}`)).pipe(
          withRequestOrigin("provider_events")
        )
      ).pipe(
        Stream.scoped,
        Stream.decodeText(),
        Stream.pipeThroughChannel(Sse.decode()),
        Stream.map((): void => undefined),
        Stream.prepend([undefined]),
        Stream.concat(Stream.fail(new LedgerError({ message: "Fluree event stream closed" }))),
        Stream.tapError(() => Effect.logWarning("Fluree events disconnected, reconnecting")),
        Stream.retry(Schedule.spaced(RECONNECT_INTERVAL)),
        Stream.catchCause(() => Stream.empty)
      );
      // One event stream serves every reader in this process.
      const changes = yield* Stream.share(Stream.merge(events, Stream.tick(POLL_INTERVAL)), {
        capacity: 1,
        strategy: "sliding",
      });

      const jsonldAt =
        (operation: RequestKind) =>
        (t: number, body: Record<string, unknown>, overflow?: LedgerError, commit?: string) => {
          const query = {
            ...body,
            "@context": { ...context, ...(body["@context"] as object | undefined) },
          };
          return sendBounded(
            operation,
            commit === undefined
              ? HttpClientRequest.post(pinned(t)).pipe(HttpClientRequest.bodyJsonUnsafe(query))
              : atNativeCommit(commit, query).pipe(
                  HttpClientRequest.setHeader("Fluree-Min-T", String(t))
                ),
            JSONLD_RESPONSE_BYTES,
            overflow,
            t
          ).pipe(Effect.withSpan("QueryGateway.jsonld"));
        };
      // Only a default opening needs /info. For any known transaction the Agent
      // JSON envelope reports the current head alongside the selected digest.
      const inspect = (
        requested?: number,
        expectedLedger?: string
      ): Effect.Effect<Observation, LedgerError> =>
        bounded(
          Effect.gen(function* () {
            // Keep one deadline per observation. A known replacement needs no more I/O.
            const incarnation = yield* guardedIncarnation;
            if (expectedLedger !== undefined && expectedLedger !== incarnation)
              return { replaced: true } as const;
            if (requested !== undefined && (!Number.isSafeInteger(requested) || requested < 1))
              return { pin: { incarnation, head: yield* guardedHead } };
            const t = requested ?? (yield* guardedHead);
            // An expected digest in the pattern would hide duplicate identities.
            // Leave this lookup at head so a rollback can return its actual t.
            const select = `SELECT ?commit FROM <txn-meta> WHERE { ?commit <https://ns.flur.ee/db#t> ${t} } LIMIT 2`;
            const answer = yield* guardedSend(
              "sparql",
              HttpClientRequest.post(`${api}/query/${ledger}`).pipe(
                HttpClientRequest.setHeaders({
                  accept: AGENT_JSON,
                  "fluree-max-bytes": String(COMMIT_ANSWER_BYTES),
                }),
                HttpClientRequest.bodyText(select, "application/sparql-query")
              ),
              COMMIT_ANSWER_BYTES
            ).pipe(Effect.flatMap(decode(CommitAnswer)));
            const pin = { incarnation, head: answer.t };
            if (answer.rowCount !== answer.rows.length) return yield* invalidResponse();
            if (t > pin.head && answer.rowCount === 0) return { pin };
            const iri = answer.rows[0]?.["?commit"];
            const commit =
              iri === undefined
                ? undefined
                : /^fluree:commit:sha256:([0-9a-f]{64})$/.exec(iri)?.[1];
            if (
              t > pin.head ||
              answer.rowCount !== 1 ||
              answer.schema["?commit"] !== "uri" ||
              commit === undefined
            )
              return yield* new LedgerError({
                message: "Cannot establish a unique commit for this query.",
              });
            return { pin, snapshot: { cut: { head: t, incarnation }, commit } };
          })
        ).pipe(Effect.withSpan("QueryGateway.inspect"));

      const gateway = QueryGateway.of({
        // The incarnation first: a head read after it belongs to that incarnation or a later
        // one, and a later one is caught by the incarnation check that follows every read.
        pin: bounded(
          Effect.gen(function* () {
            const id = yield* guardedIncarnation;
            const head = yield* guardedHead;
            return { head, incarnation: id };
          })
        ).pipe(Effect.withSpan("QueryGateway.pin")),
        inspect,
        jsonld: jsonldAt("gateway_jsonld"),
        sparql: (t, text) =>
          sendBounded(
            "sparql",
            HttpClientRequest.post(pinned(t)).pipe(
              HttpClientRequest.setHeaders({
                accept: AGENT_JSON,
                "fluree-max-bytes": `${SPARQL_MAX_BYTES}`,
              }),
              HttpClientRequest.bodyText(text, "application/sparql-query")
            ),
            SPARQL_RESPONSE_BYTES,
            undefined,
            t
          ).pipe(
            Effect.flatMap(decode(AgentJson)),
            Effect.map((result) => ({
              columns: result.schema ?? {},
              rows: result.rows,
              t: result.t,
              truncated: result.hasMore === true,
            })),
            Effect.withSpan("QueryGateway.sparql")
          ),
      });

      // Only a complete response can establish absence or damage. Transport, JSON
      // and size failures reach latestPoint before we interpret any stored rows.
      const encodingAt = (
        cut: Pin,
        query: typeof guardedQuery,
        subject: string,
        property: "bus:command" | "bus:json"
      ) =>
        Effect.gen(function* () {
          const raw = yield* query(cut.head, {
            select: ["?json", "?t"],
            ...point(subject, {
              ...(property === "bus:command" ? { "@type": "bus:AddressCommand" } : {}),
              [property]: { "@value": "?json", "@t": "?t" },
            }),
          });
          if (!Array.isArray(raw)) return yield* invalidResponse();
          if (raw.length === 0) return { status: "ABSENT", cut } as const;
          const rows = Schema.decodeUnknownOption(Rows)(raw);
          const row = Option.isSome(rows) && rows.value.length === 1 ? rows.value[0] : undefined;
          if (row === undefined) return { status: "MALFORMED", cut } as const;
          const [json, t] = row;
          if (t > cut.head) return yield* invalidResponse();
          return { status: "FOUND", json, t, cut } as const;
        });

      const readCommand = (operation: string): Effect.Effect<CommandRead> =>
        latestPoint((cut) =>
          encodingAt(cut, guardedQuery, commandIri(operation), "bus:command")
        ).pipe(Effect.withSpan("Ledger.readCommand"));

      // Whole entries need ENTRY_READ_BYTES (32 MiB), the same response budget
      // readableEntry checks before a send. An over-budget legacy entry is unavailable.
      const entryQuery = (t: number, body: Record<string, unknown>) =>
        sendBounded(
          "entry_query",
          HttpClientRequest.post(pinned(t)).pipe(
            HttpClientRequest.bodyJsonUnsafe({ "@context": context, ...body })
          ),
          ENTRY_READ_BYTES,
          undefined,
          t
        );
      const readEntry = (id: string): Effect.Effect<EntryRead> =>
        latestPoint((cut) =>
          Effect.gen(function* () {
            const value = yield* encodingAt(cut, entryQuery, messageIri(id), "bus:json");
            if (value.status !== "FOUND") return value;
            const message = Schema.decodeUnknownOption(MessageJson)(value.json);
            if (Option.isNone(message) || message.value.id !== id)
              return { status: "MALFORMED", cut } satisfies EntryRead;
            return { status: "FOUND", message: message.value, t: value.t, cut } satisfies EntryRead;
          })
        ).pipe(Effect.withSpan("Ledger.readEntry"));

      /** One update that inserts the command only while its node holds none. */
      const appendCommand = (operation: string, json: string) =>
        bounded(
          guardedSend(
            "write",
            HttpClientRequest.post(`${api}/update?ledger=${ledger}`).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                "@context": context,
                where: [
                  ["optional", { "@id": commandIri(operation), "bus:command": "?existing" }],
                  ["filter", "(not (bound ?existing))"],
                ],
                insert: {
                  "@id": commandIri(operation),
                  "@type": "bus:AddressCommand",
                  "bus:command": json,
                },
              })
            )
          )
        ).pipe(Effect.asVoid, Effect.withSpan("Ledger.appendCommand"));

      const at = (head: number, body: Readonly<Record<string, unknown>>) =>
        sendBounded(
          "mailbox_projection",
          HttpClientRequest.post(pinned(head)).pipe(
            HttpClientRequest.bodyJsonUnsafe({ "@context": context, ...body })
          ),
          JSONLD_RESPONSE_BYTES,
          undefined,
          head
        );
      const ownership = makeOwnership(
        at,
        (start, stop, body) => entryHistory("ownership", start, stop, body),
        (address, basis) =>
          Effect.gen(function* () {
            let map = transitions.get(basis);
            if (!map) {
              const read = yield* presenceAt(basis.head);
              if (read.cut.incarnation !== basis.incarnation) return yield* replaced();
              map = transitions.get(read.cut);
            }
            if (!map) return yield* replaced();
            return map.get(address);
          })
      );
      const update = (body: Readonly<Record<string, unknown>>) =>
        bounded(
          guardedSend(
            "write",
            HttpClientRequest.post(`${api}/update?ledger=${ledger}`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ "@context": context, ...body })
            )
          ).pipe(
            Effect.flatMap(decode(UpdateResponse)),
            Effect.map((response) => response.t)
          )
        );
      const unavailableCommit = () =>
        new LedgerError({ message: "Cannot establish the native commit at this pin." });
      const showCommit = (t: number) =>
        Effect.gen(function* () {
          const raw = yield* bounded(
            guardedSend(
              "show",
              HttpClientRequest.get(`${api}/show/${ledger}?commit=t:${t}`),
              JSONLD_RESPONSE_BYTES,
              t
            )
          );
          const native = yield* decode(NativeCommit)(raw);
          if (
            native.t !== t ||
            !/^b[a-z2-7]+$/.test(native.id) ||
            (t === 1 && native.id !== instance)
          )
            return yield* unavailableCommit();
          return { id: native.id, raw };
        });
      const checkedCommitAt = (source: Pin) =>
        Effect.gen(function* () {
          if (
            !Number.isSafeInteger(source.head) ||
            source.head < 1 ||
            source.incarnation !== instance ||
            (yield* bounded(guardedIncarnation)) !== instance
          )
            return yield* unavailableCommit();
          const native = yield* showCommit(source.head);
          if ((yield* bounded(guardedIncarnation)) !== instance) return yield* unavailableCommit();
          return native;
        }).pipe(Effect.withSpan("Ledger.sourceCommitAt"));
      const sourceCommitAt = (source: Pin) =>
        checkedCommitAt(source).pipe(Effect.map(({ id }) => id));
      const mailbox = makeFlureeMailbox({
        ownership,
        instance,
        timeout: QUERY_TIMEOUT,
        head: bounded(guardedHead),
        incarnation: bounded(guardedIncarnation),
        at,
        history: (from, through, body, kind) => entryHistory(kind, from, through, body),
        update,
        messageNode: toGuardedNode,
      });
      const activityLog = Effect.fn("Ledger.log")(function* (t: number, presenceCut?: Pin) {
        const cut = presenceCut?.head === t ? presenceCut : undefined;
        const witness = cut === undefined ? undefined : activityWitnesses.get(cut);
        const commit = cut === undefined ? undefined : nativeCommits.get(cut);
        const memo = previousPresence;
        if (witness === undefined || memo === undefined || memo.commit !== commit) {
          return yield* logAt({ ...gateway, jsonld: jsonldAt("activity_log") }, t, witness);
        }
        const retained = memo.commands;
        let candidate: Uint8Array | undefined;
        const nativeGateway = {
          ...gateway,
          jsonld: (_t: number, body: Record<string, unknown>) =>
            retained === undefined
              ? sendBounded(
                  "activity_log",
                  atNativeCommit(memo.commit, body),
                  JSONLD_RESPONSE_BYTES,
                  undefined,
                  t,
                  (bytes) => {
                    if (memo.bytes.byteLength + bytes.byteLength <= JSONLD_RESPONSE_BYTES) {
                      candidate = bytes;
                    }
                  }
                )
              : decodeJsonBody(retained),
        };
        const log = yield* logAt(nativeGateway, t, witness);
        // Admit only after the whole command relation validated and its presence still owns the slot.
        if (candidate !== undefined && previousPresence === memo) {
          memo.commands = candidate;
          memo.transferable = memo.transferable && orderedActivity(log, t);
        }
        return log;
      });

      return Context.make(
        Ledger,
        Ledger.of({
          instance,
          append,
          readWitness,
          designate,
          read,
          readAt,
          recentRecipients,
          mailboxCandidatesAt,
          ...(unfiltered
            ? {
                mailboxRouteSubjectsAt,
                mailboxWindowAt,
                nativeIndexFor: (cut: Pin) => nativeIndexes.get(cut)?.acquired,
              }
            : {}),
          end,
          changes,
          presenceAt,
          ownershipEraAt: (cut) =>
            bounded(
              Effect.gen(function* () {
                yield* checkEntryCut(1, cut);
                const era = yield* ownership.eraAt(cut);
                yield* checkEntryCut(1, cut);
                return era;
              })
            ).pipe(Effect.withSpan("Ledger.ownershipEraAt")),
          sourceCommitAt,
          nativeCommitFor: (source) => nativeCommits.get(source),
          admit: (entry, basis) => admitEntry(entry, basis, false),
          ...mailbox,
          appendCommand,
          readCommand,
          log: activityLog,
          direct: (address, after, upTo) =>
            directAt({ ...gateway, jsonld: jsonldAt("direct_scan") }, address, after, upTo).pipe(
              Effect.withSpan("Ledger.direct")
            ),
          readEntry,
        })
      ).pipe(Context.add(QueryGateway, gateway));
    })
  );
