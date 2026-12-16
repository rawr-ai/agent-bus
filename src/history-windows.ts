import { Effect } from "effect";
import type { LedgerError } from "./domain.ts";

/** Count windows relative to the real mailbox position, including when replaying a tail. */
export const MAILBOX_WINDOW = 500;
export const HISTORY_DEADLINE = "10 seconds";

/** One ascending scan, one pin, one projection. Callers still ask for their original,
 * cursor-relative windows. Only unrestricted history can change the query's end t. */
export const historyWindows = <A>(
  head: number,
  size: number,
  unfiltered: boolean,
  read: (
    start: number,
    stop: number,
    wide: boolean
  ) => Effect.Effect<ReadonlyArray<A>, LedgerError>,
  transaction: (row: A) => number,
  overflow: LedgerError,
  invalid: () => LedgerError
) => {
  let through = 0;
  let first = 0;
  let windows: Map<number, Array<A>> | undefined;
  return (start: number, stop: number): Effect.Effect<ReadonlyArray<A>, LedgerError> =>
    Effect.gen(function* () {
      if (!unfiltered || stop !== Math.min(start + size - 1, head))
        return yield* read(start, stop, false);
      if (start > through || start < first || (start - first) % size !== 0) {
        if (stop === head) return yield* read(start, stop, false);
        first = start;
        through = Math.min(start + 8 * size - 1, head);
        windows = undefined;
        const rows = yield* read(first, through, true).pipe(
          Effect.catchIf(
            (error) => error === overflow,
            () => Effect.succeed(undefined)
          )
        );
        // A full response cap applies even to a wider request. On overflow, use the
        // ordinary reads and their own fallbacks for this entire group of windows.
        if (rows !== undefined) {
          windows = new Map();
          for (const row of rows) {
            const t = transaction(row);
            if (t < first || t > through) return yield* invalid();
            const key = first + Math.floor((t - first) / size) * size;
            const bucket = windows.get(key);
            if (bucket === undefined) windows.set(key, [row]);
            else bucket.push(row);
          }
        }
      }
      return windows === undefined ? yield* read(start, stop, false) : (windows.get(start) ?? []);
    });
};
