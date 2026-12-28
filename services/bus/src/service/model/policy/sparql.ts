import { InvalidQuery, LedgerError } from "@agent-bus/protocol/errors";
import { MAX_ENVELOPE_BYTES, MAX_QUERY_LENGTH, MAX_SPARQL_ROWS } from "@agent-bus/protocol/query";
import { QueryGateway } from "@agent-bus/store/contract";
import { Effect } from "effect";
import SparqlJs from "sparqljs";

export const BUS = "https://rawr.ai/ns/agent-bus#";

/** Prefixes available to every query without declaring them. */
export const PREFIXES = {
  bus: BUS,
  xsd: "http://www.w3.org/2001/XMLSchema#",
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  f: "https://ns.flur.ee/db#",
};

const invalid = (message: string) => new InvalidQuery({ message });

const RDF_TYPE = `${PREFIXES.rdf}type`;
const F_T = `${PREFIXES.f}t`;
/**
 * The predicates a raw query may name: what the bus writes for an entry, except
 * bus:json (the stored entry including session claims) and the internal bus:workKey
 * lookup encoding. The allowlist also includes f:t,
 * a predicate's commit through RDF-star. Saved queries decode bus:json themselves
 * and project it, so session claims stay off every query surface.
 */
export const READABLE_PREDICATES: ReadonlyArray<string> = [
  "rdf:type",
  ...[
    "id",
    "ts",
    "from",
    "to",
    "subject",
    "body",
    "replyTo",
    "host",
    "cwd",
    "repo",
    "branch",
    "runtime",
    "status",
  ].map((name) => `bus:${name}`),
  "f:t",
];
const readable = new Set<string>(
  READABLE_PREDICATES.map((name) =>
    name === "rdf:type" ? RDF_TYPE : name === "f:t" ? F_T : `${BUS}${name.slice(4)}`
  )
);
export const JSON_REFUSAL =
  "bus:json is not readable through bus_query; use bus_run_query for decoded entries and damage counts.";

/** The bus: classes an entry is typed with, which a query may name as terms. */
const BUS_CLASSES = new Set([`${BUS}Message`, `${BUS}Presence`]);
const notReadable = (iri: string) =>
  iri === `${BUS}json`
    ? JSON_REFUSAL
    : `<${iri}> is not readable through bus_query; it reads ${READABLE_PREDICATES.join(", ")}.`;

/**
 * Checks an IRI in any position. A bus: IRI must be a readable predicate or an
 * entry class, so bus:json and unlisted bus: terms are refused even outside a
 * predicate position (a quoted triple built with TRIPLE(), VALUES, a function).
 */
const unreadableTerm = (iri: string): string | undefined =>
  iri.startsWith(BUS) && !readable.has(iri) && !BUS_CLASSES.has(iri) ? notReadable(iri) : undefined;

/** Every path step must traverse a readable predicate, including inside a repeated path. */
const unreadable = (predicate: unknown): string | undefined => {
  const invalidPredicate =
    "That predicate is not allowed: name each predicate (bus_queries lists them).";
  if (typeof predicate !== "object" || predicate === null) return invalidPredicate;
  if ("termType" in predicate) {
    if (predicate.termType === "Variable") {
      return "A variable predicate is not allowed: name each predicate (bus_queries lists them).";
    }
    if (predicate.termType === "NamedNode" && "value" in predicate) {
      const iri = String(predicate.value);
      return readable.has(iri) ? undefined : notReadable(iri);
    }
    return invalidPredicate;
  }
  if (
    "type" in predicate &&
    predicate.type === "path" &&
    "pathType" in predicate &&
    "items" in predicate
  ) {
    const op = predicate.pathType;
    if (op === "!") {
      return "Negated property sets are not allowed: name each predicate (bus_queries lists them).";
    }
    if (!Array.isArray(predicate.items) || predicate.items.length === 0) return invalidPredicate;
    for (const item of predicate.items) {
      const found = unreadable(item);
      if (found !== undefined) return found;
    }
    if (op !== "^" && op !== "/" && op !== "|" && op !== "+") {
      return "Each path step must follow a listed predicate. Use only ^, /, | and + as path operators.";
    }
    return undefined;
  }
  return invalidPredicate;
};

/**
 * The first predicate, or bus: IRI in any position, anywhere in the tree (quoted
 * triples included) that a raw query may not read.
 */
const firstUnreadable = (node: unknown): string | undefined => {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = firstUnreadable(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof node !== "object" || node === null) return undefined;
  if ("termType" in node && node.termType === "NamedNode" && "value" in node) {
    const found = unreadableTerm(String(node.value));
    if (found !== undefined) return found;
  }
  if ("predicate" in node) {
    const found = unreadable(node.predicate);
    if (found !== undefined) return found;
  }
  for (const value of Object.values(node)) {
    const found = firstUnreadable(value);
    if (found !== undefined) return found;
  }
  return undefined;
};

/** The first construct that would read outside the pinned bus ledger, if any. */
const reachesOut = (node: unknown): string | undefined => {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = reachesOut(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof node !== "object" || node === null) return undefined;
  if ("from" in node) return "FROM and FROM NAMED";
  if ("type" in node && node.type === "service") return "SERVICE";
  if ("type" in node && node.type === "graph") return "GRAPH";
  for (const value of Object.values(node)) {
    const found = reachesOut(value);
    if (found !== undefined) return found;
  }
  return undefined;
};

export interface ValidatedSelect {
  /** The query regenerated from its syntax tree, with the server's row cap applied. */
  readonly text: string;
  /** The caller's own LIMIT when it is within the cap and kept as written. */
  readonly callerLimit: number | undefined;
}

/**
 * Checks that a query is one SPARQL SELECT over the bus ledger alone: no FROM
 * or FROM NAMED (the ledger and commit are pinned by the request path), no
 * GRAPH and no SERVICE, which Fluree can answer with an empty success that
 * would pass for a complete result. Returns the query regenerated from its
 * syntax tree, so caller comments, which Fluree reads for PRAGMA request
 * options, never reach the server. A LIMIT above the cap, or none, becomes the
 * cap plus one sentinel row.
 */
export const validateSelect = (text: string) =>
  Effect.gen(function* () {
    if (text.trim() === "" || text.length > MAX_QUERY_LENGTH) {
      return yield* invalid(`A query must be 1-${MAX_QUERY_LENGTH} characters.`);
    }
    const parsed = yield* Effect.try({
      try: () => new SparqlJs.Parser({ prefixes: PREFIXES, sparqlStar: true }).parse(text),
      catch: (cause) =>
        invalid(`Not valid SPARQL: ${cause instanceof Error ? cause.message : String(cause)}`),
    });
    if (parsed.type !== "query" || parsed.queryType !== "SELECT") {
      return yield* invalid("Only SELECT queries are allowed.");
    }
    const outside = reachesOut(parsed);
    if (outside !== undefined) {
      return yield* invalid(
        `${outside} is not allowed: a query reads the bus ledger alone, at the commit t it is pinned to.`
      );
    }
    const unread = firstUnreadable(parsed);
    if (unread !== undefined) return yield* invalid(unread);
    const written = parsed.limit;
    const keep = written !== undefined && written <= MAX_SPARQL_ROWS;
    // The IRIs were checked as parsed (prefixes and BASE resolved); regenerate them absolute.
    const { base: _base, ...resolved } = parsed;
    const query: SparqlJs.SelectQuery = keep
      ? { ...resolved, prefixes: {} }
      : { ...resolved, prefixes: {}, limit: MAX_SPARQL_ROWS + 1 };
    return {
      text: new SparqlJs.Generator({ sparqlStar: true }).stringify(query),
      callerLimit: keep ? written : undefined,
    } satisfies ValidatedSelect;
  });

/**
 * The largest k in 0..n for which fits(k) holds, by binary search (sizes grow with
 * k), then stepping down until it fits, in case a size is not quite monotonic.
 * 0 when nothing fits.
 */
export const largestFitting = (n: number, fits: (k: number) => boolean) => {
  if (fits(n)) return n;
  let low = 0;
  let high = n - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  let k = low;
  while (k > 0 && !fits(k)) k -= 1;
  return k;
};

export const SPARQL_NOTE = `Rows are SPARQL bindings at t, keyed by variable, not messages: one message can give many rows or none. complete means every solution of the query as written is here; cut says which server cap stopped it (rows: more than ${MAX_SPARQL_ROWS} solutions; bytes: the byte budget). limitReached means your own LIMIT may have stopped it. Page with your own ORDER BY and OFFSET or a keyset at the same t, or use bus_run_query.`;

export interface SparqlEnvelope {
  readonly name: "sparql";
  readonly ledger: string;
  readonly t: number;
  readonly currentHeadT?: number;
  readonly unit: "binding";
  readonly columns: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly complete: boolean;
  readonly cut?: "rows" | "bytes";
  readonly limitReached?: true;
  readonly note: string;
}

/**
 * Runs a caller's SPARQL SELECT read-only at one commit: validated and
 * regenerated first, pinned to `t` (head by default) of one ledger incarnation,
 * capped at MAX_SPARQL_ROWS with a sentinel and at MAX_ENVELOPE_BYTES, whole rows trimmed.
 */
export const runSparql = (text: string, t: number | undefined) =>
  Effect.gen(function* () {
    const gateway = yield* QueryGateway;
    const validated = yield* validateSelect(text);
    const pin = yield* gateway.pin;
    if (t !== undefined && (!Number.isSafeInteger(t) || t < 1 || t > pin.head)) {
      return yield* invalid(`t must be a commit from 1 to ${pin.head}.`);
    }
    const at = t ?? pin.head;
    const result = yield* gateway.sparql(at, validated.text);
    if (result.t !== at) {
      return yield* new LedgerError({ message: "Fluree answered at another commit." });
    }
    const after = yield* gateway.pin;
    if (after.incarnation !== pin.incarnation || after.head < at) {
      return yield* new LedgerError({
        message: "The ledger was replaced while the query ran; run it again.",
      });
    }
    const overCap = validated.callerLimit === undefined && result.rows.length > MAX_SPARQL_ROWS;
    const rows = overCap ? result.rows.slice(0, MAX_SPARQL_ROWS) : result.rows;
    const firstCut = overCap
      ? ("rows" as const)
      : result.truncated
        ? ("bytes" as const)
        : undefined;
    const envelope = (kept: number): SparqlEnvelope => {
      const cut = kept < rows.length ? (firstCut ?? "bytes") : firstCut;
      return {
        name: "sparql",
        ledger: pin.incarnation,
        t: at,
        ...(after.head > at ? { currentHeadT: after.head } : {}),
        unit: "binding",
        columns: result.columns,
        rows: rows.slice(0, kept),
        complete: cut === undefined,
        ...(cut === undefined ? {} : { cut }),
        ...(validated.callerLimit !== undefined && rows.length === validated.callerLimit
          ? { limitReached: true as const }
          : {}),
        note: SPARQL_NOTE,
      };
    };
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const kept = largestFitting(rows.length, (k) => size(envelope(k)) <= MAX_ENVELOPE_BYTES);
    const envelopeNow = envelope(kept);
    // An empty preview is never returned: no binding fitting means the first one is oversized.
    if (kept === 0 && (rows.length > 0 || result.truncated)) {
      return yield* invalid(
        `The first binding (row 1) at t=${at} alone exceeds the result byte limit; select fewer or shorter values.`
      );
    }
    return envelopeNow;
  });
