import { Context, Effect, Layer, Schema } from "effect";
import { LedgerError } from "./domain.ts";

/** The ledger's identity at one moment: its head commit and the incarnation it belongs to. */
export interface Pin {
  /** The latest commit `t`. */
  readonly head: number;
  /**
   * The id of the ledger's first commit. A ledger replaced under the same
   * alias has another, so `t` alone never names a snapshot across replacements.
   */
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
 * Read-only access to the ledger for queries. Every query is pinned in the
 * request path to one commit (`/query/{ledger}@t:{t}`), so it reads what was
 * visible at that commit and nothing else; there is no method that writes.
 */
export class QueryGateway extends Context.Service<
  QueryGateway,
  {
    readonly pin: Effect.Effect<Pin, LedgerError>;
    /** A JSON-LD query at commit `t`. Only a response over the byte limit fails with the supplied marker. */
    readonly jsonld: (
      t: number,
      body: Record<string, unknown>,
      overflow?: LedgerError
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
      jsonld: () => Effect.fail(unavailable()),
      sparql: () => Effect.fail(unavailable()),
    })
  );
}

function unavailable() {
  return new LedgerError({ message: "Queries need the Fluree ledger." });
}
