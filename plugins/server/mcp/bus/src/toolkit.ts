import { WakeInput, Woken } from "@agent-bus/protocol/commands";
import { MAX_WAIT_SECONDS } from "@agent-bus/protocol/limits";
import {
  Ack,
  Attention,
  Bulletin,
  Directory,
  Failure,
  History,
  Join,
  Leave,
  ListPeers,
  Local,
  Lookup,
  Orient,
  Owned,
  Publish,
  Queries,
  Query,
  Read,
  RunQuery,
  SetActivity,
  Takeover,
  Wait,
} from "@agent-bus/protocol/mcp";
import {
  CheckWakeBindingRequest,
  MAX_WAKE_COVERAGE_IDS,
  MAX_WAKE_OBSERVATION_BYTES,
  ObserveWakeRequest,
  WakeBindingCheck,
  WakeObservation,
} from "@agent-bus/protocol/wake";
import { Struct } from "effect";
import { Tool, Toolkit } from "effect/ai";

const ObserveWake = Tool.make("bus_observe_wake", {
  description: `Internal loopback wake-source observation, not a subscription or mail read. Returns native binding, cut, ready/news and complete proposed coverage. latestEligibleAt is the chronologically latest currently eligible recorded message time, not the observation clock; it is absent when not ready, and an invalid eligible timestamp refuses. Capture only when ready && news, atomically with coverage in the caller's store; serialize observation through capture or CAS a retained revision. Preserve coverage behind unresolved notices. Same-run renewals retain binding; leave, takeover, replay/new run or ledger replacement fence it. No cursor, activity, hook, waiter or native wake mark changes. Empty/suppressed observations preserve previous coverage. Arguments fit ${MAX_WAKE_OBSERVATION_BYTES} UTF-8 JSON bytes; complete results fit maxResultBytes (default/max ${MAX_WAKE_OBSERVATION_BYTES}), including duplicated text/structured channels, excluding JSON-RPC framing; at most ${MAX_WAKE_COVERAGE_IDS} rung ids, never truncated. Excess or primary message/presence damage refuses. Auxiliary activity/directory uncertainty follows the unchanged native wake law, not proof every auxiliary record was readable. Freshly observe on activation, restart, pending resolution and bounded-wait expiry, since a peek, a replay or an empty read emits no ledger change. Recheck binding/access at external send admission; this cut is not lasting authority. Not exposed by the hosted peer.`,
  parameters: ObserveWakeRequest,
  success: WakeObservation,
  failure: Failure,
})
  .annotateMerge(Lookup)
  .annotate(Tool.Strict, true);

const CheckWakeBinding = Tool.make("bus_check_wake_binding", {
  description: `Internal loopback check of a complete captured native holding, not mail observation or subscription authority by itself. Returns binding and observationCut only after current session/runtime/local-installation/history/run checks. Ordinary renewal preserves the run; leave/rejoin, takeover, replay, runtime or history change refuses the captured binding. No mail, cursor, activity or mute eligibility is read; no state, native marks, hooks or waiters change. Already captured notices are not invalidated by later read, mute, inactivity or oversized unread backlog. Primary presence damage or unavailable authority refuses, never substitutes a new binding. Complete arguments and duplicated text/structured result carrier each fit ${MAX_WAKE_OBSERVATION_BYTES} UTF-8 JSON bytes, excluding JSON-RPC framing. A later cross-machine change can race this cut; external sends must also pass current grants, finite lease and callback checks. Not exposed by the hosted peer.`,
  parameters: CheckWakeBindingRequest,
  success: WakeBindingCheck,
  failure: Failure,
})
  .annotateMerge(Lookup)
  .annotate(Tool.Strict, true);

// Not read-only: it moves the mark of what the session was woken for.
const Wake = Tool.make("bus_wake", {
  description: `For agent-bus's Claude Code hook, which wakes the session; sessions don't call this. Waits up to ${MAX_WAIT_SECONDS} seconds for previously unwoken mail to an address the session joined as Claude from this bus installation, and returns those addresses. A compact hook uses fresh to ring unchanged unread mail again and exits after its first nonempty response. Returns no message bodies and acknowledges no mail; a newer call from the same session ends this one.`,
  parameters: WakeInput,
  success: Woken,
  failure: Failure,
}).annotateMerge(Local);

export const BusToolkit = Toolkit.make(
  Join,
  Takeover,
  Publish,
  SetActivity,
  Directory,
  Bulletin,
  Orient,
  Attention,
  Read,
  Wait,
  Ack,
  Wake,
  ObserveWake,
  CheckWakeBinding,
  Owned,
  ListPeers,
  History,
  Query,
  RunQuery,
  Queries,
  Leave
);

// Both local revisions use the same subset of the authority's Effect tools.
export const stationTools = Struct.pick(BusToolkit.tools, [
  "bus_join",
  "bus_takeover",
  "bus_leave",
  "bus_publish",
  "bus_activity",
  "bus_directory",
  "bus_bulletin",
  "bus_orient",
  "bus_attention",
  "bus_read",
  "bus_wait",
  "bus_wake",
  "bus_ack",
  "bus_owned_addresses",
  "bus_peers",
  "bus_history",
  "bus_run_query",
  "bus_queries",
]);
