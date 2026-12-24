import { LedgerError } from "@agent-bus/protocol/errors";
import { Context, Effect, Layer, Schema } from "effect";

/** The ledger's identity at one moment: its head commit and the incarnation it belongs to. */
export interface Pin {
  /** The latest commit `t`. */
  readonly head: number;
  /** The first commit's ID. Two diverging histories can share this ancestor. */
  readonly incarnation: string;
}

// Zero is a position before the first commit, never an assertion time. Decode
// even lookahead rows before grouping, retaining a ranking or deciding activity.
export const assertionAt = (t: number) =>
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: t }));

export const entryRowsAt = (t: number) =>
  Schema.Array(Schema.Tuple([assertionAt(t), Schema.String, Schema.NullOr(Schema.String)]));

export type EntryPage = ReturnType<typeof entryRowsAt>["Type"];
type Key = readonly [number, string, ...unknown[]];

// Fluree compares tied strings in UTF-8 order, including legacy non-BMP IDs.
const compareKeys = (a: Key, b: Key) =>
  a[0] - b[0] || Buffer.compare(Buffer.from(a[1]), Buffer.from(b[1]));

/** Cross the last consumed key strictly. Equal keys within a page can expose damage. */
export const validEntryPage = (
  rows: EntryPage,
  size: number,
  bound: Key | undefined,
  direction: "after" | "before"
) => {
  if (rows.length > size + 1) return false;
  const sign = direction === "after" ? 1 : -1;
  if (bound !== undefined && rows[0] !== undefined && sign * compareKeys(rows[0], bound) <= 0)
    return false;
  for (const [index, row] of rows.entries()) {
    const previous = rows[index - 1];
    if (previous !== undefined && sign * compareKeys(row, previous) < 0) return false;
  }
  return true;
};

/** The selected position and its full digest, resolved from the provider. */
export interface Snapshot {
  readonly cut: Pin;
  readonly commit: string;
}

/** A replacement is conclusive at genesis. An out-of-range t has a head but no snapshot. */
export type Observation =
  | { readonly replaced: true }
  | { readonly pin: Pin; readonly snapshot?: Snapshot };

/** Agent JSON's result for a single-ledger SELECT. */
export interface SparqlResult {
  /** Each variable's datatype, or its datatypes when they vary. */
  readonly columns: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** The commit Fluree reports it read. */
  readonly t: number;
  /** Fluree cut rows to its byte budget: formatter metadata, not the end of the relation. */
  readonly truncated: boolean;
}

/**
 * Read-only access to the ledger. Saved pages also name the full native
 * commit at their selected transaction, including on a continuation.
 */
export class QueryGateway extends Context.Service<
  QueryGateway,
  {
    readonly pin: Effect.Effect<Pin, LedgerError>;
    /** Only a nested read may reuse its caller's opening observation. Closures stay live. */
    readonly opened?: Snapshot;
    /** Observe the live head and resolve a saved view, including on a continuation. */
    readonly inspect: (
      t?: number,
      expectedLedger?: string
    ) => Effect.Effect<Observation, LedgerError>;

    /** A JSON-LD query at commit `t`. Only a response over the byte limit fails with the supplied marker. */
    readonly jsonld: (
      t: number,
      body: Record<string, unknown>,
      overflow?: LedgerError,
      commit?: string
    ) => Effect.Effect<unknown, LedgerError>;
    /** An already validated SPARQL SELECT at commit `t`, as budgeted Agent JSON. */
    readonly sparql: (t: number, text: string) => Effect.Effect<SparqlResult, LedgerError>;
  }
>()("agent-bus/QueryGateway") {
  /** For stores without a query engine (the tests' JSONL ledger): every call refuses. */
  static readonly layerUnavailable = Layer.succeed(
    QueryGateway,
    QueryGateway.of({
      pin: Effect.fail(unavailable()),
      inspect: () => Effect.fail(unavailable()),
      jsonld: () => Effect.fail(unavailable()),
      sparql: () => Effect.fail(unavailable()),
    })
  );
}

function unavailable() {
  return new LedgerError({ message: "Queries need the Fluree ledger." });
}

/** Bind all JSON-LD reads in one page, including its nested lookups. */
export const atCommit = (gateway: typeof QueryGateway.Service, snapshot: Snapshot) => {
  if (gateway.opened === snapshot) return gateway;
  const { cut, commit } = snapshot;
  return QueryGateway.of({
    ...gateway,
    opened: snapshot,
    jsonld: (at, body, marker, requested) =>
      at === cut.head && (requested === undefined || requested === commit)
        ? gateway.jsonld(at, body, marker, commit)
        : Effect.fail(
            new LedgerError({ message: "The requested commit changed during this query." })
          ),
  });
};
