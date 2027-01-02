import type { LedgerError } from "@agent-bus/protocol/errors";
import type { MailboxCandidate } from "@agent-bus/store/contract";
import { Clock, Effect } from "effect";

type IO<A> = Effect.Effect<A, LedgerError>;
type TypeRow = readonly [subject: string, t: number, asserted: boolean];
type RouteRow = readonly [
  subject: string,
  p: string,
  value: unknown,
  t: number,
  asserted: boolean,
  datatype: unknown,
];
type Candidate = {
  subject: string;
  end: number;
  routing?: NonNullable<MailboxCandidate["routing"]>;
};
const SUBJECT_BATCH = 100;

const typeElapsed = (elapsed: bigint) => {
  if (elapsed < 250_000_000n) return "under_250ms";
  if (elapsed < 500_000_000n) return "250ms_to_500ms";
  if (elapsed < 1_000_000_000n) return "500ms_to_1s";
  if (elapsed < 2_000_000_000n) return "1_to_2s";
  if (elapsed < 4_000_000_000n) return "2_to_4s";
  if (elapsed < 6_000_000_000n) return "4_to_6s";
  if (elapsed < 8_000_000_000n) return "6_to_8s";
  return "8s_or_more";
};

const routeOf = (end: number, rows: ReadonlyArray<RouteRow>) => {
  let id: string | undefined;
  let from: string | undefined;
  const to: Array<string> = [];
  for (const [, p, value, t, asserted, datatype] of rows) {
    if (
      !asserted ||
      t !== end ||
      typeof value !== "string" ||
      (datatype !== "xsd:string" && datatype !== "http://www.w3.org/2001/XMLSchema#string")
    )
      return undefined;
    switch (p) {
      case "bus:id":
      case "https://rawr.ai/ns/agent-bus#id":
        if (id !== undefined) return undefined;
        id = value;
        break;
      case "bus:from":
      case "https://rawr.ai/ns/agent-bus#from":
        if (from !== undefined) return undefined;
        from = value;
        break;
      case "bus:to":
      case "https://rawr.ai/ns/agent-bus#to":
        to.push(value);
        break;
      default:
        return undefined;
    }
  }
  return id !== undefined && from !== undefined ? { id, from, to } : undefined;
};

/** One read owns these candidates. Later edits invalidate the original group,
 * including across a physical batch boundary or a switch to separate scans. */
export const candidateHistory = () => {
  const candidates: Array<Candidate> = [];
  const watching = new Map<string, Array<Candidate>>();
  const window = (typed: ReadonlyArray<TypeRow>, sweep: boolean) => {
    const current = new Map<string, Array<RouteRow>>();
    for (const [subject] of typed) current.set(subject, []);
    const collect = (row: RouteRow) => {
      const subject = row[0];
      const earlier = watching.get(subject);
      if (earlier !== undefined) {
        for (const candidate of earlier) delete candidate.routing;
        watching.delete(subject);
      }
      current.get(subject)?.push(row);
    };
    const finish = () => {
      for (const [subject, end, asserted] of typed) {
        const candidate: Candidate = { subject, end };
        const rows = current.get(subject);
        const routing = asserted && rows !== undefined ? routeOf(end, rows) : undefined;
        if (routing !== undefined) {
          candidate.routing = routing;
          if (sweep) {
            const earlier = watching.get(subject) ?? [];
            earlier.push(candidate);
            watching.set(subject, earlier);
          }
        }
        candidates.push(candidate);
      }
    };
    return { current, collect, finish };
  };
  return { candidates, watching, window };
};

/** Every type candidate needs its routing history from the start of its window through the
 * final cut. For longer histories, sparse scans can use fewer requests by subject. */
export const scanMailboxCandidates = (
  from: number,
  head: number,
  windowSize: number,
  types: (start: number, stop: number) => IO<ReadonlyArray<TypeRow>>,
  routes: (
    start: number,
    stop: number,
    subjects?: ReadonlyArray<string>
  ) => IO<ReadonlyArray<RouteRow>>,
  overflow: LedgerError,
  invalid: () => LedgerError,
  prefix?: ReturnType<typeof candidateHistory>
) =>
  Effect.gen(function* () {
    const windows = new Map<number, ReadonlyArray<TypeRow>>();
    let batches = 0;
    const scan = prefix ?? candidateHistory();
    const { watching, candidates } = scan;
    const retained = watching.size > 0;
    let first = head + 1;
    // Only separate scans reach the longest mailbox.range bucket.
    const started = head - from > 32_000 ? yield* Clock.monotonicTimeNanos : undefined;
    for (let start = from + 1; start <= head; start += windowSize) {
      const stop = Math.min(head, start + windowSize - 1);
      const typed = yield* types(start, stop);
      // After an overflow, check the completed groups from the first unread
      // window, even if no more types occur. Count each subject in that batch once.
      const includeRetained = retained && start === from + 1;
      if (typed.length === 0 && !includeRetained) continue;
      if (typed.some(([, end]) => end < start || end > stop)) return yield* invalid();
      first = Math.min(first, start);
      const subjects = new Set(typed.map(([subject]) => subject));
      if (includeRetained) {
        for (const subject of watching.keys()) subjects.add(subject);
      }
      batches += Math.ceil(subjects.size / SUBJECT_BATCH);
      windows.set(start, typed);
    }
    if (started !== undefined) {
      const elapsed = (yield* Clock.monotonicTimeNanos) - started;
      yield* Effect.annotateCurrentSpan("mailbox.type_elapsed", typeElapsed(elapsed));
    }
    const oneWindow = head - from <= windowSize;
    const sweep = (retained || !oneWindow) && batches >= Math.ceil((head - first + 1) / windowSize);
    for (let start = first; start <= head; start += windowSize) {
      const stop = sweep ? Math.min(head, start + windowSize - 1) : head;
      const typed = windows.get(start) ?? [];
      const { current, collect, finish } = scan.window(typed, sweep);
      if (!current.size && !watching.size) continue;
      const readRoutes = (low: number, high: number, subjects?: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          for (const row of yield* routes(low, high, subjects)) {
            if (row[3] < low || row[3] > high) return yield* invalid();
            collect(row);
          }
        });
      // A lookup across the unread suffix can overflow where the original
      // window-by-window scan fit. Keep the subject restriction on each retry.
      const split = (batch: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          for (let low = start; low <= stop; low += windowSize) {
            yield* readRoutes(low, Math.min(stop, low + windowSize - 1), batch);
          }
        });
      const selective = Effect.gen(function* () {
        const subjects = [...new Set([...watching.keys(), ...current.keys()])];
        for (let offset = 0; offset < subjects.length; offset += SUBJECT_BATCH) {
          const batch = subjects.slice(offset, offset + SUBJECT_BATCH);
          yield* readRoutes(start, stop, batch).pipe(
            Effect.catchIf(
              (error) => retained && stop - start + 1 > windowSize && error === overflow,
              () => split(batch)
            )
          );
        }
      });
      // A single window can scan the predicates once for several subjects. Keep the
      // smaller response for a lone subject, and retain the sweep strategy for longer scans.
      const wholeWindow =
        oneWindow && !sweep
          ? current.size >= 2
          : sweep && watching.size + current.size > SUBJECT_BATCH;
      if (wholeWindow) {
        // Unrelated subjects cannot become candidates. If they exhaust the response budget,
        // retry the same range with bounded subject batches.
        yield* readRoutes(start, stop).pipe(
          Effect.catchIf(
            (error) => error === overflow,
            () => selective
          )
        );
      } else {
        yield* selective;
      }
      // A selective read already checked these subjects through the pinned head.
      if (!sweep) watching.clear();
      finish();
    }
    return candidates;
  });
