import type { Pages } from "@agent-bus/pages/contract";
import { Cause, Effect, type Scope } from "effect";
import {
  type HistoryInput,
  type HistoryObservation,
  INVESTIGATION_PAGE_SIZE,
  type InvestigationPage,
  type InvestigationPageInput,
  MAX_PAGES,
  MAX_PEERS,
  MAX_PEERS_PAGE,
  MAX_THREAD_MESSAGES,
  type PeersObservation,
  type ThreadInput,
  type ThreadObservation,
} from "../../../../../../../../viewer/shared/public.ts";
import {
  BusError,
  type Failure,
  IdentityMismatch,
  type InvestigationFailure,
  ObservationTimeout,
  ObservationUnavailable,
  PageRejected,
} from "../errors";
import {
  projectHistory,
  projectInvestigationPage,
  projectPeers,
  projectThread,
} from "./projection";

export interface Observations {
  readonly history: (criteria: HistoryInput) => Effect.Effect<HistoryObservation, Failure>;
  readonly peers: () => Effect.Effect<PeersObservation, Failure>;
  readonly thread: (request: ThreadInput) => Effect.Effect<ThreadObservation, Failure>;
  /** One page of a pinned investigation, checked against its reference. */
  readonly investigationPage: (
    input: InvestigationPageInput
  ) => Effect.Effect<InvestigationPage, InvestigationFailure>;
}
/** A page's continuation, read without trusting the page: projection validates it whole. */
const nextOf = (page: unknown): string | undefined => {
  if (typeof page !== "object" || page === null || !Object.hasOwn(page, "next")) return undefined;
  const next: unknown = Reflect.get(page, "next");
  return typeof next === "string" ? next : undefined;
};
const rowCount = (page: unknown): number => {
  if (typeof page !== "object" || page === null || !Object.hasOwn(page, "rows")) return 0;
  const rows: unknown = Reflect.get(page, "rows");
  return Array.isArray(rows) ? rows.length : 0;
};

export const makeObservations = ({ permits, timeout, runQuery }: Pages): Observations => {
  /**
   * Follows `next` with the same name and args, so every page reads the first page's
   * commit (or `t`, when given), until `enough` rows or the traversal ends; at most
   * MAX_PAGES pages.
   */
  const traverse = (
    name: "history" | "search" | "peers" | "thread",
    args: Record<string, unknown>,
    enough: number,
    t?: number
  ) =>
    Effect.gen(function* () {
      const pages: unknown[] = [];
      let rows = 0;
      let cursor: string | undefined;
      do {
        const page = yield* runQuery({
          name,
          args,
          ...(t === undefined ? {} : { t }),
          ...(cursor === undefined ? {} : { cursor }),
        });
        pages.push(page);
        rows += rowCount(page);
        cursor = nextOf(page);
      } while (cursor !== undefined && rows < enough && pages.length < MAX_PAGES);
      return pages;
    });

  /** One observation: one permit and one deadline, however many pages it reads. */
  const observe = <A>(read: Effect.Effect<A, unknown, Scope.Scope>) =>
    Effect.suspend(() => {
      // timeoutOrElse waits for the losing read but discards its exit. A failed
      // finalizer must still reach the caller when cancellation or timeout wins.
      let defect = false;
      return read.pipe(
        Effect.scoped,
        Effect.mapError(() => new ObservationUnavailable()),
        permits.withPermits(1),
        Effect.onError((cause) =>
          Effect.sync(() => {
            defect = Cause.hasDies(cause);
          })
        ),
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () => Effect.fail(new ObservationTimeout()),
        }),
        Effect.onError((cause) =>
          defect && !Cause.hasDies(cause)
            ? Effect.die(new Error("Observation failed"))
            : Effect.void
        )
      );
    });
  const projected = <A>(project: () => A) =>
    Effect.try({ try: project, catch: () => new ObservationUnavailable() });

  return {
    history: (criteria) =>
      observe(
        Effect.gen(function* () {
          const participants =
            criteria.participant === undefined ? {} : { participants: [criteria.participant] };
          const pages =
            criteria.query === undefined
              ? yield* traverse(
                  "history",
                  { ...participants, direction: "backward", limit: criteria.limit },
                  criteria.limit
                )
              : yield* traverse(
                  "search",
                  { ...participants, text: criteria.query, limit: criteria.limit },
                  criteria.limit
                );
          return yield* projected(() => projectHistory(pages, criteria, new Date().toISOString()));
        })
      ),
    peers: () =>
      observe(
        Effect.gen(function* () {
          const pages = yield* traverse("peers", { limit: MAX_PEERS_PAGE }, MAX_PEERS);
          return yield* projected(() => projectPeers(pages, new Date().toISOString()));
        })
      ),
    thread: (request) =>
      observe(
        Effect.gen(function* () {
          const pages = yield* traverse(
            "thread",
            { id: request.id, limit: MAX_THREAD_MESSAGES },
            MAX_THREAD_MESSAGES,
            request.t
          );
          return yield* projected(() => projectThread(pages, request, new Date().toISOString()));
        })
      ),
    investigationPage: ({ reference, cursor }) =>
      // Only the upstream read takes the permit and deadline; checking the page after it
      // keeps its own failures from becoming unavailable.
      observe(
        runQuery({
          name: "history",
          args: { ...reference.criteria, limit: INVESTIGATION_PAGE_SIZE },
          t: reference.t,
          ...(cursor === undefined ? {} : { cursor }),
        }).pipe(
          Effect.map((raw) => ({ raw })),
          Effect.catchIf(
            (error) => error.reason === "tool",
            () => Effect.succeed({ busError: true } as const)
          )
        )
      ).pipe(
        Effect.flatMap(
          (read): Effect.Effect<InvestigationPage, BusError | IdentityMismatch | PageRejected> => {
            if ("busError" in read) return Effect.fail(new BusError());
            let checked: ReturnType<typeof projectInvestigationPage>;
            try {
              checked = projectInvestigationPage(read.raw, reference);
            } catch {
              return Effect.fail(new PageRejected());
            }
            return "mismatch" in checked
              ? Effect.fail(new IdentityMismatch({ field: checked.mismatch }))
              : Effect.succeed(checked.page);
          }
        )
      ),
  };
};
