import {
  type CodexConnections,
  type CodexError,
  CodexRouteCurrent,
  type OrdinaryStore,
} from "@agent-bus/native/contract";
import {
  formatNudge,
  nudgeHead,
  type StationVisit,
  sameWakeBinding,
  type VisitReport,
  type WakeBinding,
} from "@agent-bus/protocol/wake";
import { Effect } from "effect";
import type { DispatchAuthority } from "../../../../model/ports/index.js";
import { type Cleanup, makeDispatchExecutor, type VisitQueue } from "./executor.ts";

export interface VisitHome {
  readonly store: OrdinaryStore;
  readonly native: CodexConnections;
  readonly generation: string;
}

type Outcome = VisitReport["outcome"];

function failure(error: CodexError, queued: boolean): Outcome {
  if (error.message.includes("direct app-server input is not allowed")) return "refused";
  const deferred =
    error.helperDeferred || error.method === "compare-owner" || error.method === "status";
  if (queued) return deferred ? "borrow-deferred" : "borrow-failed";
  return deferred ? "deferred" : "failed";
}

/** One home lifetime. Only exact receipts survive visits, never authority to act. */
export function makeVisitor({ store, native, generation }: VisitHome) {
  const receipts = new Map<string, Cleanup & { binding: WakeBinding }>();
  return Effect.fn("Station.visit")(function* (input: StationVisit, authority: DispatchAuthority) {
    const { binding, joinId, action, prior, marks, visit } = input;
    const { address, session: threadId } = binding;
    const previous = receipts.get(address);
    const cleanup =
      previous && sameWakeBinding(previous.binding, binding)
        ? previous
        : { binding: { ...binding }, posted: undefined };
    let live = true;
    const executor = makeDispatchExecutor(
      {
        kind: "ordinary",
        store,
        native,
        generation,
        binding,
        joinId,
        threadId,
        current: () => live,
        nudge: formatNudge(address),
        nudgeHead: nudgeHead(address),
      },
      cleanup
    );
    const queue: VisitQueue = { early: action === "recheck" };
    let borrowing = false;
    const attempt = Effect.gen(function* (): Effect.fn.Return<Outcome, CodexError> {
      // A new offer cannot turn a previous obligation into another command.
      const pending = yield* executor.pending;
      if (pending) {
        const terminal = yield* executor.recover(pending);
        if ((yield* authority.retire(terminal)).status === "CLOSED")
          yield* executor.settled(pending);
        return pending.action === "add" && terminal.outcome !== "unused" ? "unknown" : "failed";
      }
      if (!executor.current() || (action === "remove") !== (marks.length === 0)) return "failed";
      const terminal = yield* executor.execute(
        {
          status: "ACTION",
          action: action === "recheck" ? "add" : action,
          prior,
          marks,
        },
        (key) => authority.decide(key),
        queue
      );
      if (terminal && terminal !== "idle") {
        const closed = yield* authority.retire(terminal);
        if (closed.status !== "CLOSED") return queue.issued ? "unknown" : "failed";
        yield* executor.settled(terminal.key);
        if (terminal.outcome === "unknown") {
          if (queue.failure && failure(queue.failure, false) === "refused") return "refused";
          return "unknown";
        }
        if (terminal.outcome === "unused" && !queue.failure) return "failed";
      }
      if (queue.failure) return failure(queue.failure, queue.observed === "queued");
      if (action === "remove") return "idle";
      if (queue.observed !== "queued") return queue.observed ?? "failed";

      // The helper and its claim have closed. Inspection and native handback
      // must not keep the queue grant open or grant cleanup for a listed item.
      if (!queue.rollout || !executor.current()) return "borrow-failed";
      borrowing = true;
      const inspection = yield* queue.rollout.inspect;
      if (!inspection.compatible) return "covered";
      if (!executor.current()) return "borrow-failed";
      const result = yield* native.daemon.borrow(threadId, executor.bindIssue(authority));
      return result === "held" || result === "loaded" ? "covered" : result;
    });
    const outcome = yield* attempt.pipe(
      Effect.provideService(CodexRouteCurrent, executor.current),
      Effect.catchTag("CodexError", (error) =>
        Effect.succeed(
          queue.issued && !borrowing
            ? ("unknown" as const)
            : failure(error, queue.observed === "queued")
        )
      ),
      Effect.ensuring(
        Effect.sync(() => {
          live = false;
          if (cleanup.posted) receipts.set(address, cleanup);
          else receipts.delete(address);
        })
      )
    );
    yield* Effect.annotateCurrentSpan({ "station.action": action, "station.outcome": outcome });
    return { visit, outcome, posted: cleanup.posted !== undefined } satisfies VisitReport;
  });
}
