import { LedgerError } from "@agent-bus/protocol/errors";
import type { QueryGateway, Snapshot } from "@agent-bus/store/contract";
import { Effect, Schema } from "effect";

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

// Only a nested Bus read may reuse an opening. The provider still observes each close live.
const opening = Symbol("page opening");
type PageGateway = typeof QueryGateway.Service & { readonly [opening]?: Snapshot };

export const openingOf = (gateway: PageGateway) => gateway[opening];

/** Bind all JSON-LD reads in one page, including its nested lookups. */
export const atCommit = (gateway: PageGateway, snapshot: Snapshot): PageGateway => {
  if (gateway[opening] === snapshot) return gateway;
  const { cut, commit } = snapshot;
  return {
    ...gateway,
    [opening]: snapshot,
    jsonld: (at, body, marker, requested) =>
      at === cut.head && (requested === undefined || requested === commit)
        ? gateway.jsonld(at, body, marker, commit)
        : Effect.fail(
            new LedgerError({ message: "The requested commit changed during this query." })
          ),
  };
};
