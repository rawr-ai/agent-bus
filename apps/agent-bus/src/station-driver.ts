import type { openOrdinaryNative } from "@agent-bus/native/providers/codex";
import type { VisitReport } from "@agent-bus/protocol/wake";
import { createClient } from "@agent-bus/station/client";
import { Effect } from "effect";
import type { dispatchAuthority } from "./station-dispatch";

type Home = Effect.Success<ReturnType<typeof openOrdinaryNative>>;
type Authority = ReturnType<typeof dispatchAuthority>;

// Abort the local invocation and let it settle before releasing the native
// provider or its journal. A completed RPC never grants a subsequent action.
const call = <A>(invoke: (signal: AbortSignal) => Promise<A>) =>
  Effect.callback<A, Error>((resume, signal) => {
    const done = invoke(signal).then(
      (result) => resume(Effect.succeed(result)),
      () => resume(Effect.fail(new Error("Station dispatch failed.")))
    );
    return Effect.promise(() => done);
  });

/** A single consumer for this installation. The authority owns the roster,
 * scheduling and change feed. The station keeps only its native receipts. */
export const runStationDriver = Effect.fn("Station.driver")(function* (
  home: Home,
  authority: Authority
) {
  const { store } = home;
  const recovery = createClient({ store, authority: { retire: authority.retire } }).dispatch;
  const { dispatch } = createClient({
    ...home,
    authority,
    generation: Bun.randomUUIDv7(),
  });

  // An open grant can make the address invisible to the sweep, including
  // after withdrawal. Retire from the local journal without waiting for mail.
  const recover = Effect.gen(function* () {
    const result = yield* call((signal) => recovery.outstanding(undefined, { signal }));
    if (result.status !== "ok") return false;
    for (const action of result.actions) {
      // A busy helper leaves its own address fenced. Other addresses can run.
      yield* call((signal) => recovery.retire(action, { signal }));
    }
    return true;
  });

  let report: VisitReport | undefined;
  let unavailable = false;
  while (true) {
    const next = (yield* recover)
      ? yield* authority.next({ method: "next", wait: true, ...(report && { report }) })
      : { status: "UNKNOWN" as const };
    // A reply can be lost after the authority accepted our report. Reconnect
    // without repeating the visit or carrying a stale report to a new writer.
    report = undefined;
    if (next.status === "UNKNOWN") {
      if (!unavailable)
        yield* Effect.logWarning("Station wake delivery unavailable. Reconnecting.");
      unavailable = true;
      yield* Effect.sleep("5 seconds");
      continue;
    }
    if (unavailable) yield* Effect.logInfo("Station wake delivery reconnected.");
    unavailable = false;
    if (next.status === "VISIT") report = yield* call((signal) => dispatch.visit(next, { signal }));
  }
});
