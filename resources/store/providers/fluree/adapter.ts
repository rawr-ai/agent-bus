import { LedgerError } from "@agent-bus/protocol/errors";
import { Clock, Context, Duration, Effect, Layer, Option, Schedule, Schema, Stream } from "effect";
import { Sse } from "effect/encoding";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  ENTRY_READ_BYTES,
  type FlureeConfig,
  type FlureeCreation,
  HISTORY_DEADLINE,
  type InstallationStore,
  Ledger,
  type MailboxStores,
  type Observation,
  type Pin,
  POLL_INTERVAL,
  QueryGateway,
} from "../../contract.ts";
import {
  type DeadlineStage,
  expired,
  tracedMailboxRequests,
  withRequestOrigin,
} from "../../observation.ts";
import { type HistoryKind, type RequestKind, type RequestSummary } from "./request-summary.ts";

/** The pause before reconnecting Fluree's event stream. */
export const RECONNECT_INTERVAL = Duration.seconds(5);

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

const requestAge = (elapsed: bigint) => {
  if (elapsed < 1_000_000_000n) return "under_1s";
  if (elapsed < 5_000_000_000n) return "1_to_5s";
  if (elapsed < 9_000_000_000n) return "5_to_9s";
  return "9s_or_more";
};

const invalidResponse = () => new LedgerError({ message: "Fluree returned an invalid response." });
const httpFailure = (status: number) =>
  new LedgerError({ message: `Fluree request failed (HTTP ${status}).` });

const Exists = Schema.Struct({ exists: Schema.Boolean });
const apiFor = (config: FlureeConfig) => `${config.url.replace(/\/$/, "")}/v1/fluree`;
// Fetch reads RequestInit at execution time, including after a layer has opened. Bind this
// policy to every request from the provider, rather than the fiber which happened to open it.
const providerTransport = (base: HttpClient.HttpClient) =>
  HttpClient.transformResponse(base, (effect) =>
    Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (options) =>
      effect.pipe(
        // Keep the enclosing ledger spans. Tracing every HTTP request adds
        // duplicate spans and propagates trace context to the database.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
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
const flureeLedgerExists = (config: FlureeConfig) =>
  Effect.gen(function* () {
    const client = authenticated(providerTransport(yield* HttpClient.HttpClient), config);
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
  ledger: Schema.Struct({ t: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  t: Schema.optionalKey(Schema.Unknown),
  commitId: Schema.optionalKey(Schema.Unknown),
});
const Commit = Schema.Struct({ id: Schema.String });
const NativeCommit = Schema.Struct({
  id: Schema.String,
  t: Schema.Int,
  parents: Schema.optionalKey(Schema.Array(Schema.String)),
});
const Tip = Schema.Struct({
  commits: Schema.Tuple([Schema.Struct({ t: Schema.Int, commit_id: Schema.String })]),
});
const UpdateResponse = Schema.Struct({ t: Schema.Int });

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

/**
 * Encode the service's search defaults in the configuration graph before
 * writing any entries, so the initial installation needs no reindex.
 */
const fullTextConfig = (ledger: string, { ownershipEra, context, fullText }: MailboxStores) => ({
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
          "f:defaultLanguage": fullText.language,
          "f:property": fullText.properties.map((property) => ({
            "@type": "f:FullTextProperty",
            "f:target": { "@id": property },
          })),
        },
      },
    ],
  },
});

const CreationReceipt = Schema.Struct({
  ledger_id: Schema.String,
  t: Schema.Int,
  commit: Schema.Struct({ hash: Schema.String }),
});

/**
 * Dispatch once after the caller durably consumes its creation grant. The caller excludes other
 * writers until it opens this incarnation. At t=0 there is no commit CID to identify a replacement.
 */
const createFlureeLedgerOnce = (
  stores: MailboxStores,
  config: FlureeConfig
): Effect.Effect<FlureeCreation, never, HttpClient.HttpClient> => {
  const unknown = { status: "UNKNOWN" } as const;
  return Effect.gen(function* () {
    const client = HttpClient.withScope(
      authenticated(providerTransport(yield* HttpClient.HttpClient), config)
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
      fullTextConfig(normalized, stores)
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
    }).pipe(
      Effect.provide(layerFluree(stores, { ...config, ledger: normalized }, { existingOnly: true }))
    );
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: () => Effect.succeed(unknown) }),
    Effect.catch(() => Effect.succeed(unknown))
  );
};

interface FlureeOptions {
  readonly existingOnly?: boolean;
  readonly requestSummary?: RequestSummary;
  /** Lower the mailbox carrier response limit for a constrained reader; never raises the ceiling. */
  readonly mailboxHistoryBytes?: number;
  /** Only on a ledger where every historical endpoint grants the same unrestricted access. */
  readonly unfilteredHistory?: boolean;
  /** Only on a dedicated default graph with stable, unfiltered commits and no inference. */
  readonly reuseUnchangedNativeActivity?: boolean;
}

/** All installed opens use this guarded path. Only disposable callers need
 * the layer that can initialize an empty ledger without a grant. */
export const bindFluree = (stores: MailboxStores) => ({
  installation: {
    exists: flureeLedgerExists,
    createOnce: (config: FlureeConfig) => createFlureeLedgerOnce(stores, config),
    openExisting: (config: FlureeConfig, options?: Omit<FlureeOptions, "existingOnly">) =>
      layerFluree(stores, config, { ...options, existingOnly: true }),
  } satisfies InstallationStore,
  layerFluree: (config: FlureeConfig, options?: FlureeOptions) =>
    layerFluree(stores, config, options),
});

/**
 * A ledger on one Fluree transaction server, shared over HTTP by every bus
 * process; the server serializes writers. Each message is one commit, and a
 * cursor is the last commit `t` read. The server's event stream only wakes
 * readers: reading from the cursor decides what is delivered.
 */
const layerFluree = (stores: MailboxStores, config: FlureeConfig, options?: FlureeOptions) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const { context } = stores;
      const base = providerTransport(yield* HttpClient.HttpClient);
      const summary = options?.requestSummary;
      const provider = authenticated(base, config);
      const eventsProvider = withoutEventAuthorization(base);
      const client = HttpClient.withScope(successful(provider));
      const eventsClient = HttpClient.withScope(successful(eventsProvider));
      const plainClient = HttpClient.withScope(provider);
      const plainEventsClient = HttpClient.withScope(eventsProvider);
      const execute = (
        operation: RequestKind | "mailbox_evidence",
        request: HttpClientRequest.HttpClientRequest,
        cut?: number
      ) => {
        const events = operation === "events_open";
        if (summary === undefined) {
          return (events ? eventsClient : client).execute(request);
        }
        const response = (events ? plainEventsClient : plainClient).execute(request);
        // The diagnostic wire has a fixed stride. Count the union as one candidate
        // query, while traces retain the specific request that was interrupted.
        const kind = operation === "mailbox_evidence" ? "candidate_events" : operation;
        return summary.observe(kind, cut, response).pipe(Effect.flatMap(requireSuccess));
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
        operation: RequestKind | "mailbox_evidence",
        request: HttpClientRequest.HttpClientRequest,
        maxBytes: number,
        overflow?: LedgerError,
        cut?: number,
        inspectBody?: (bytes: Uint8Array) => void
      ) =>
        Effect.gen(function* () {
          // A scan may have already spent most of its budget on earlier requests.
          const started = tracedMailboxRequests.has(operation)
            ? yield* Clock.monotonicTimeNanos
            : undefined;
          const interrupted = (phase: "headers" | "body") =>
            Effect.gen(function* () {
              const attributes = { "mailbox.interrupted": operation, "mailbox.phase": phase };
              if (started === undefined) return yield* Effect.annotateCurrentSpan(attributes);
              yield* Effect.annotateCurrentSpan({
                ...attributes,
                "mailbox.request_age": requestAge((yield* Clock.monotonicTimeNanos) - started),
              });
            });
          const response = yield* execute(operation, request, cut).pipe(
            Effect.onInterrupt(() => interrupted("headers"))
          );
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
            ),
            Effect.onInterrupt(() => interrupted("body"))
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

      const writeConfig = postJson(
        `/update?ledger=${ledger}`,
        fullTextConfig(config.ledger, stores)
      );

      const observedTip = (value: unknown) =>
        decode(Info)(value).pipe(
          Effect.map((info) => {
            const head = info.ledger.t;
            if (summary !== undefined) {
              const index = (value as { ledger: { "index-t"?: unknown } }).ledger["index-t"];
              summary.hints(head, index);
            }
            const commitId = info.commitId;
            return {
              head,
              nativeCommit:
                info.t === head &&
                typeof commitId === "string" &&
                /^b[a-z2-7]{1,127}$/.test(commitId)
                  ? commitId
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
      const bounded = <A, E>(effect: Effect.Effect<A, E>, stage?: DeadlineStage) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: QUERY_TIMEOUT,
            orElse: () =>
              stage
                ? expired(stage)
                : Effect.fail(new LedgerError({ message: "Fluree request timed out." })),
          })
        );

      // Opening the ledger needs the same bounded first-commit read as revalidation.
      const instance = yield* bounded(guardedIncarnation);

      const unavailable = () =>
        new LedgerError({
          message: "The entry snapshot is unavailable or the ledger was replaced.",
        });
      const checkEntryCut = (from: number, cut: Pin) =>
        Effect.gen(function* () {
          if (
            cut.incarnation !== instance ||
            !Number.isSafeInteger(cut.head) ||
            !Number.isSafeInteger(from) ||
            from < 0 ||
            from > cut.head ||
            (yield* guardedIncarnation) !== instance
          )
            return yield* unavailable();
          const head = yield* guardedHead;
          if (head < cut.head) return yield* unavailable();
          return head;
        });

      const entryHistory = (
        kind: HistoryKind | "mailbox_evidence",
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
              ...body,
              from: `${config.ledger}@t:${start}`,
              to: `${config.ledger}@t:${stop}`,
            })
          ),
          bytes,
          overflow,
          start
        );

      const budget = options?.mailboxHistoryBytes;
      const carrierBytes =
        budget !== undefined && Number.isSafeInteger(budget) && budget > 0
          ? Math.min(budget, JSONLD_RESPONSE_BYTES)
          : JSONLD_RESPONSE_BYTES;
      const carrierOverflow = capacity(carrierBytes);
      const routeOverflow = capacity(JSONLD_RESPONSE_BYTES);
      const atNativeCommit = (commit: string, body: Record<string, unknown>) =>
        HttpClientRequest.post(
          `${api}/query/${encodeURIComponent(`${config.ledger}@commit:${commit}`)}`
        ).pipe(HttpClientRequest.bodyJsonUnsafe({ "@context": context, ...body }));

      // Each (re)connection wakes readers once, since commits may have landed while disconnected.
      const events = Stream.unwrap(
        // Open first. A hint before HTTP admission misses commits during connection setup.
        execute("events_open", HttpClientRequest.get(`${api}/events?ledger=${ledger}`)).pipe(
          withRequestOrigin("provider_events"),
          Effect.map((response) =>
            response.stream.pipe(
              Stream.decodeText(),
              Stream.pipeThroughChannel(Sse.decode()),
              Stream.map((): void => undefined),
              Stream.prepend([undefined])
            )
          )
        )
      ).pipe(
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
      const dispatch = (body: Readonly<Record<string, unknown>>) =>
        guardedSend(
          "write",
          HttpClientRequest.post(`${api}/update?ledger=${ledger}`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ "@context": context, ...body })
          )
        );
      const update = (body: Readonly<Record<string, unknown>>) =>
        bounded(
          dispatch(body).pipe(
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
      const methods = stores.open({
        history: {
          name: config.ledger,
          end,
          guardedHead,
          bounded,
          checkEntryCut,
          unfiltered: options?.unfilteredHistory === true,
          carrierOverflow,
          routeOverflow,
          history: (kind, start, stop, body) => {
            if (kind === "message_history")
              return query(kind, start, {
                ...body,
                from: `${config.ledger}@t:${start}`,
                to: `${config.ledger}@t:${stop}`,
              });
            if (kind === "recent_recipients") return entryHistory(kind, start, stop, body, 65536);
            if (kind === "carriers" || kind === "mailbox_evidence")
              return entryHistory(kind, start, stop, body, carrierBytes, carrierOverflow);
            return entryHistory(kind, start, stop, body, JSONLD_RESPONSE_BYTES, routeOverflow);
          },
        },
        guarded: {
          instance,
          timeout: QUERY_TIMEOUT,
          head: guardedHead,
          incarnation: guardedIncarnation,
          bounded,
          checkEntryCut,
          at,
          guardedQuery,
          history: (from, through, body, kind) => entryHistory(kind, from, through, body),
          update,
          insert: (node) => postJson(`/insert?ledger=${ledger}`, node),
          entryQuery,
          writeCommand: (body) => bounded(dispatch(body)).pipe(Effect.asVoid),
        },
        activity: {
          retainedBytes: JSONLD_RESPONSE_BYTES,
          reuseUnchanged: options?.reuseUnchangedNativeActivity === true,
          bounded: (effect) => bounded(effect, "presence"),
          tip: guardedTip,
          showCommit,
          checkedCommitAt,
          decodeJsonBody,
          presence: (kind, head, body) =>
            query(kind, head, { ...body, from: `${config.ledger}@t:${head}` }),
          nativePresence: (commit, head, body) => {
            // A borrowed witness must fit the activity path's cap in actual response bytes.
            // Effect's JSON decoder uses the same cached buffer, so it does not read the body again.
            return Effect.gen(function* () {
              const response = yield* execute("presence", atNativeCommit(commit, body), head);
              return {
                response: yield* response.json,
                bytes: yield* response.arrayBuffer,
              };
            }).pipe(Effect.scoped, Effect.option);
          },
          nativeCommands: (commit, head, body, observe) =>
            sendBounded(
              "activity_log",
              atNativeCommit(commit, body),
              JSONLD_RESPONSE_BYTES,
              undefined,
              head,
              observe
            ),
          log: jsonldAt("activity_log"),
          direct: jsonldAt("direct_scan"),
        },
      });

      return Context.make(
        Ledger,
        Ledger.of({ instance, end, changes, sourceCommitAt, ...methods })
      ).pipe(Context.add(QueryGateway, gateway));
    })
  );
