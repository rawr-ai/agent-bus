import { Effect } from "effect";
import type { Subscriber } from "../../../../../../../../src/domain.ts";
import type { Entry, Ledger } from "../../../../../../../../src/Ledger.ts";
import { incompleteMailbox, readMailboxSlice } from "../../../../../../../../src/mailbox-read.ts";
import type { Pin } from "../../../../../../../../src/Query.ts";

/** The lengths of every whole-commit prefix of an ordered slice, shortest first. */
const groupEnds = (entries: ReadonlyArray<Entry>) => {
  const counts: Array<number> = [];
  for (let count = 1; count <= entries.length; count++) {
    if (count === entries.length || entries[count - 1]?.end !== entries[count]?.end)
      counts.push(count);
  }
  return counts;
};

/** A whole-commit prefix of unread mail and the position just past it. */
export interface Prefix {
  readonly count: number;
  readonly through: number;
  /** It serves everything readable at its cut, so it may pass over the rest to the head. */
  readonly exhausted: boolean;
}

const prefixOf = (
  entries: ReadonlyArray<Entry>,
  count: number,
  head: number,
  limit: number | undefined
): Prefix => {
  const exhausted = count === entries.length && (limit === undefined || count < limit);
  return { count, through: exhausted ? head : (entries[count - 1]?.end ?? head), exhausted };
};

/**
 * The longest whole-commit prefix within `limit` that `fits`, which must be monotone in the
 * prefix; `first` is the shortest, for a refusal to name what it needs.
 */
export const longestPrefix = (
  entries: ReadonlyArray<Entry>,
  head: number,
  limit: number | undefined,
  fits: (prefix: Prefix) => boolean
) => {
  const ends = groupEnds(entries);
  const first = prefixOf(entries, ends[0] ?? 0, head, undefined);
  const allowed = ends.filter((count) => limit === undefined || count <= limit);
  let low = 0;
  let high = allowed.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const count = allowed[middle - 1];
    if (count !== undefined && fits(prefixOf(entries, count, head, limit))) low = middle;
    else high = middle - 1;
  }
  const chosen = allowed[low - 1];
  return {
    chosen: chosen === undefined ? undefined : prefixOf(entries, chosen, head, limit),
    first,
  };
};

/**
 * Reconstructs a recorded batch: the subscriber's mail in (from, through], reconciled as whole
 * commit groups at the recorded cut. Damage at or before `through` refuses; damage after it
 * cannot undo a prefix already proved. `boundary` says whether `through` is a position a read
 * could have recorded there: the cut's head, or the end of a served commit.
 */
export const servedPrefix = (
  ledger: Pick<Ledger["Service"], "readAt" | "mailboxCandidatesAt">,
  from: number,
  through: number,
  cut: Pin,
  subscriber: Subscriber
) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(through) || through <= from || through > cut.head)
      return { entries: [], boundary: false };
    const { entries, damage } = yield* readMailboxSlice(ledger, from, cut, subscriber);
    if (damage !== undefined && damage <= through) return yield* incompleteMailbox(damage);
    const served = entries.filter(({ end }) => end <= through);
    return {
      entries: served,
      boundary: through === cut.head || served.at(-1)?.end === through,
    };
  });
