import {
  type DispatchRequest,
  type DispatchResult,
  fitsDispatchReturn,
  isIssueAction,
  MAX_DISPATCH_BYTES,
  sameWakeBinding,
} from "@agent-bus/protocol/wake";
import type { Ledger } from "@agent-bus/store/contract";
import { Effect } from "effect";
import type { WakeAccess } from "../../../../model/policy";
import { latestPresences } from "../../../../model/policy/subscriptions";
import { type NativeDelivery, wakeBinding } from "./delivery";
import { wakeMarks } from "./inventory";

import type { makeVisitPull } from "./visits";

const unknown = { status: "UNKNOWN" } as const;
const blocked = { status: "BLOCKED" } as const;
const refused = { status: "REFUSED" } as const;

/** The permit orders local decisions. The durable predicate covers a disconnect
 * or writer restart between permission and irreversible station retirement. */
export function makeStationDispatch(
  installation: string,
  { permits, local }: WakeAccess,
  ledger: Ledger["Service"],
  inspect: NativeDelivery["inspectWake"],
  openVisits: () => ReturnType<typeof makeVisitPull>
) {
  let pull: ReturnType<typeof makeVisitPull> | undefined;
  return (request: DispatchRequest): Effect.Effect<DispatchResult> => {
    if (request.method === "next") return Effect.suspend(() => (pull ??= openVisits())(request));
    const { binding, joinId } =
      request.method === "observe"
        ? request
        : request.method === "decide"
          ? request.key
          : request.terminal.key;
    const { address } = binding;
    const denied = request.method === "observe" ? blocked : refused;
    if (binding.installation !== installation || binding.runtime !== "codex")
      return Effect.succeed(denied);
    return Effect.gen(function* () {
      const { openDispatch, closeDispatch } = ledger;
      if (!openDispatch || !closeDispatch) return denied;
      // Retirement can still be necessary after a local withdrawal. It grants
      // no access to the holding and cannot acknowledge mail.
      if (request.method === "retire") {
        return { status: yield* closeDispatch(request.terminal.key) };
      }
      const { cut, entries } = yield* ledger.presenceAt();
      const holder = latestPresences(entries).get(address);
      if (
        holder?.presence.status !== "joined" ||
        !local(holder) ||
        holder.joinId !== joinId ||
        holder.presence.codexThreadId !== binding.session ||
        !sameWakeBinding(wakeBinding(holder, cut), binding)
      )
        return denied;

      // The guarded mailbox projection already includes the closed predecessor
      // at this cut. A failed inspection never attempted to open a grant.
      const checked = yield* Effect.result(inspect(holder, cut));
      if (checked._tag === "Failure") return denied;
      const { prior, pending } = checked.success;
      if (prior === undefined) return denied;
      if (request.method === "decide" && prior !== request.key.prior) return refused;
      if (pending === "suppressed")
        return request.method === "observe" ? ({ status: "IDLE" } as const) : refused;
      const action = pending === "idle" ? "remove" : "add";
      const marks = pending === "idle" ? [] : wakeMarks(binding, pending.cursor, pending.messages);
      if (action === "add" && !marks.length) return denied;
      if (request.method === "observe") {
        const observation = { status: "ACTION", action, prior, marks } as const;
        return Buffer.byteLength(JSON.stringify(observation)) <= MAX_DISPATCH_BYTES
          ? observation
          : blocked;
      }
      const { key } = request;
      // A resume or daemon start requires the same fresh eligible mail as an add.
      // Observing that mail never selects or authorizes a native action.
      const eligible = isIssueAction(key.action) ? action === "add" : key.action === action;
      if (!eligible || !fitsDispatchReturn(key)) return refused;
      const grant = { status: "GRANTED", key, marks } as const;
      // Check the *complete* return before issuing permission. Never clip evidence.
      if (Buffer.byteLength(JSON.stringify(grant)) > MAX_DISPATCH_BYTES) return refused;
      const opened = yield* openDispatch(key, cut);
      return opened === "OPENED" ? grant : { status: opened };
    }).pipe(
      permits.exclusive(address),
      Effect.orElseSucceed(() => unknown),
      Effect.withSpan("Bus.stationDispatch")
    );
  };
}
