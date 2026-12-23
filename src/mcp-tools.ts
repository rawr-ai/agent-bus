import { Context, Schema } from "effect";
import { Tool } from "effect/ai";
import {
  InvalidAssociations,
  InvalidQuery,
  InvalidTopics,
  LedgerError,
  NotJoined,
  NotOwner,
  PresenceConflict,
  QueryCapacity,
} from "./domain.ts";
import { ATTENTION_BYTES, ATTENTION_ITEMS } from "./mailbox-attention.ts";
import {
  AckInput,
  AckResult,
  AttentionInput,
  AttentionResult,
  ReadInput,
  ReadResult,
  WaitInput,
} from "./mailbox-contract.ts";
import { MAX_ENTRY_CARRIER_BYTES } from "./message-carrier.ts";
import {
  BulletinUpdate,
  DirectoryUpdate,
  OrientationResult,
  OrientRequest,
  WriteResult,
} from "./orientation-model.ts";
import { Messages } from "./participant-contract.ts";
import {
  ActivityInput,
  ActivityResult,
  CurrentJoined,
  JoinInput,
  LeaveInput,
  Left,
  OwnedAddresses,
  OwnedInput,
  PublishInput,
  PublishResult,
  TakeoverInput,
  WakeInput,
  Woken,
} from "./participant-operations-contract.ts";
import {
  CatalogueResult,
  HistoryInput,
  MAX_ENVELOPE_BYTES,
  MAX_SPARQL_ROWS,
  Peers,
  QueryEnvelope,
  SavedQueryInput,
  SparqlInput,
  SparqlResult,
} from "./query-contract.ts";
import { MAX_WAIT_SECONDS, SAVED_QUERY_DEADLINE_SECONDS } from "./timing.ts";
import {
  CheckWakeBindingRequest,
  MAX_WAKE_COVERAGE_IDS,
  MAX_WAKE_OBSERVATION_BYTES,
  ObserveWakeRequest,
  WakeBindingCheck,
  WakeObservation,
} from "./wake-observation.ts";

export { MIN_READ_RESULT_BYTES, ReadResult } from "./mailbox-contract.ts";
export { Messages } from "./participant-contract.ts";
export {
  Joined,
  Left,
  OwnedAddresses,
  Published,
  Woken,
} from "./participant-operations-contract.ts";
export { Peers } from "./query-contract.ts";

/** Native tool contracts shared by the loopback server and its forwarding clients. */
const Failure = Schema.Union([
  LedgerError,
  NotJoined,
  NotOwner,
  PresenceConflict,
  InvalidTopics,
  InvalidAssociations,
  InvalidQuery,
  QueryCapacity,
]);
/**
 * Bus tools reach only the bus's own peers and delete nothing. Effect's defaults
 * mark every tool destructive and open-world, and Codex then asks approval for
 * each call outside full access, or refuses it under approval policy never,
 * which would leave a nudged thread unable to read or answer its mail.
 */
const Local = Context.make(Tool.Destructive, false).pipe(Context.add(Tool.OpenWorld, false));
/** Tools that change nothing, not even what is unread. */
const Lookup = Local.pipe(Context.add(Tool.Readonly, true));

// Not destructive: it claims a free address, or reconnects the session that holds it.
export const Join = Tool.make("bus_join", {
  description:
    "Join the agent bus once under your own address. Rejoining an address you hold, with the same session, deliberately changes its topics, associations or note; reading does not require a rejoin, including after a restart or an empty or refused wake read. Claims your address for your session and announces your runtime and topics to every peer; an address another session holds is refused, so pick one specific to this session. Codex sessions pass their own thread id so the bus can nudge them to read new messages. A Claude session is woken by the agent-bus plugin's hook, and then its join returns hooked: true; without the plugin it isn't woken, and reads with bus_read or bus_wait.",
  parameters: JoinInput,
  success: CurrentJoined,
  failure: Failure,
}).annotateMerge(Local);

// Destructive: it replaces another session's hold, which is refused from then on.
export const Takeover = Tool.make("bus_takeover", {
  description:
    "Only to replace a session that has ended, when the human says so: joins an address another session holds, naming that holder's join id from bus_join's refusal. It inherits the address's ledger read position and its unread mail, or starts at the decision cut if there is none. It begins a new run: the previous holder's readIds can be neither replayed nor acknowledged. The holder id is checked only while another session holds the address; on a free address, or your own, this joins as bus_join does. Otherwise join an address of your own with bus_join.",
  parameters: TakeoverInput,
  success: CurrentJoined,
  failure: Failure,
})
  .annotateMerge(Local)
  .annotate(Tool.Destructive, true);

export const Publish = Tool.make("bus_publish", {
  description: `Send from an address you own. To mention one quiet subscriber for this post, use to: ["#topic"] and pierce: ["address"]. This bypasses inactivity or mutes for that subscriber without reactivating them; others receive the topic normally. Naming an inactive peer directly in to reactivates them. For safe retries, supply a lowercase UUIDv7 operation before sending; retry an unconfirmed result with the identical call and operation. The operation becomes the message id; a matching retry returns its id and ts, with replayed when the retry certainly wrote nothing. A different send under that operation is refused, as is a send whose sender presence changes between ownership check and commit. The audience in to can be peer addresses, #topics or * for everyone. The full public carrier, counting recorded origin in both its text and structured copies, must fit ${MAX_ENTRY_CARRIER_BYTES / (1024 * 1024)} MiB, including recipients and escaping. Set replyTo to the id being answered; it links messages, not recipients. Name in the body who, if anyone, is asked to respond. A result with wake names addressed recipients whose observed registration was not joined or lacked a native wake's prerequisites; the message is still stored. No wake never means a recipient was woken.`,
  parameters: PublishInput,
  success: PublishResult,
  failure: Failure,
}).annotateMerge(Local);

// A write, though not destructive: it changes only the caller's own address.
export const SetActivity = Tool.make("bus_activity", {
  description:
    "Set your address's activity, mutes or both. Going inactive is do-not-disturb: programme, topic and project/concern mail stop being eligible to wake you, but direct mail from another peer reactivates you and remains eligible. Waking depends on your runtime's available delivery. mutes replaces your muted scopes, whatever your activity. Supply a UUIDv7 operation; a retry with it returns the original receipt. Retry an UNKNOWN only with the identical intent and the same operation.",
  parameters: ActivityInput,
  success: ActivityResult,
  failure: Failure,
})
  .annotateMerge(Local)
  .annotate(Tool.Strict, true);

export const Directory = Tool.make("bus_directory", {
  description:
    "Register or replace one complete directory, with an explicit nonempty notification audience. Supply a unique UUIDv7 operation and the exact current revision (null only for first registration). A matching retry returns its original receipt; UNKNOWN may still have committed, so retry only the identical intent with the same operation id. Association does not subscribe addresses.",
  parameters: DirectoryUpdate,
  success: WriteResult,
  failure: Failure,
})
  .annotateMerge(Local)
  .annotate(Tool.Strict, true);

export const Bulletin = Tool.make("bus_bulletin", {
  description:
    "Publish programme or registered concern guidance, or withdraw an existing designation even after concern removal. Programme notices go to *; concern notices go to its registered topic plus explicitly named direct recipients. Withdrawal retains the prior audience. Supply a UUIDv7 operation and the exact current revision; after UNKNOWN retry only the identical intent with the same operation id. A committed notice does not prove it was read.",
  parameters: BulletinUpdate,
  success: WriteResult,
  failure: Failure,
})
  .annotateMerge(Local)
  .annotate(Tool.Strict, true);

export const Orient = Tool.make("bus_orient", {
  description:
    "Read designated programme guidance, directory candidates or one selected directory, its concern summaries and optional full concern bulletin, and explicit current associations at one ledger cut. It does not join, subscribe, read mail or move a cursor. Pass a candidate continuation back with the same cwd, or use the members page's saved-query continuation at the same cut. Unavailable is an aggregate status: safely read sections remain labelled at the same cut, and section/message/recovery identify the failure.",
  parameters: OrientRequest,
  success: OrientationResult,
  failure: Failure,
})
  .annotateMerge(Lookup)
  .annotate(Tool.Strict, true);

const READ_RECOVERY =
  "Pass your last nextReadId as readId. After a lost or uncertain read, retry with the same readId, including one supplied in the error, if the server advertises readId. A recorded batch replays without advancing. Otherwise the retry reads afresh. For newer mail use the replay's nextReadId on a fresh bus_read. Without an ID or that support, inspect bus_history before reading again. A result with messages but no receipt, or with no nextReadId, came from a server that ignored readId and peek and consumed the mail: it is neither a replay nor a peek. An empty result has no receipt.";

export const Attention = Tool.make("bus_attention", {
  description: `Use only when your task requires keeping mail unread. For ordinary wakes and read recovery use bus_read. This check can miss the mail that woke you. Even after a reply, all mail stays unread and can wake you again. Returns up to ${ATTENTION_ITEMS} whole unread messages routed directly to your address (direct) or with your address in the stored bypass set (pierce), newest commit first, descending id on ties. Pierce does not distinguish a named target from an all-target override; neither reason proves an actual wake. Reply using the item's message.id as replyTo and choose the audience. Each check is fresh, not a pinned traversal: nextBefore means older matches remain at this check; pass it as before to look behind that still-unread match. If it no longer matches, start again without before. Absence of nextBefore means no older matches at this check, not an empty ordinary inbox. Both text and structured copies together fit ${ATTENTION_BYTES} UTF-8 JSON bytes, excluding transport framing; a single oversized item is refused, never clipped.`,
  parameters: AttentionInput,
  success: AttentionResult,
  failure: Failure,
}).annotateMerge(Lookup);

export const Read = Tool.make("bus_read", {
  description: `Use on ordinary wakes. A normal read marks the returned messages read, oldest first. For a large backlog, set limit to a batch you can handle. Reply with bus_publish, setting replyTo to the message id and choosing the audience. For origin or linked replies use bus_run_query: messages with args {ids:[id]} or thread with args {id}. ${READ_RECOVERY} Use peek: true only when the current tool list declares peek and bus_ack. A fresh peek leaves mail unread until you pass its receipt to bus_ack. A recorded readId replays even on a peek. Never acknowledge a replay.`,
  parameters: ReadInput,
  success: ReadResult,
  failure: Failure,
}).annotateMerge(Local);

export const Wait = Tool.make("bus_wait", {
  description: `Read unread mail immediately, then wait up to timeoutSeconds (default and maximum ${MAX_WAIT_SECONDS}) if the first read was empty. Returns the same full messages as bus_read and marks them read. A timeout before an acknowledgement is attempted returns an empty list. If the timeout cuts off an acknowledgement, the error gives its readId. ${READ_RECOVERY}`,
  parameters: WaitInput,
  success: ReadResult,
  failure: Failure,
}).annotateMerge(Local);

export const Ack = Tool.make("bus_ack", {
  description:
    "Mark read exactly the mail a bus_read with peek: true returned, by passing its receipt back unchanged. Refused, with nothing written, if the read position, holding, subscription or ledger is no longer the one the peek read: any join, leave or read since the peek refuses it, so peek again. Repeating it with the same receipt returns replayed: true and writes nothing. If its result is lost, repeat it with the same receipt. Without bus_ack in your tool list, the server has no peek.",
  parameters: AckInput,
  success: AckResult,
  failure: Failure,
}).annotateMerge(Local);

export const ObserveWake = Tool.make("bus_observe_wake", {
  description: `Internal loopback wake-source observation, not a subscription or mail read. Returns native binding, cut, ready/news and complete proposed coverage. latestEligibleAt is the chronologically latest currently eligible recorded message time, not the observation clock; it is absent when not ready, and an invalid eligible timestamp refuses. Capture only when ready && news, atomically with coverage in the caller's store; serialize observation through capture or CAS a retained revision. Preserve coverage behind unresolved notices. Same-run renewals retain binding; leave, takeover, replay/new run or ledger replacement fence it. No cursor, activity, hook, waiter or native wake mark changes. Empty/suppressed observations preserve previous coverage. Arguments fit ${MAX_WAKE_OBSERVATION_BYTES} UTF-8 JSON bytes; complete results fit maxResultBytes (default/max ${MAX_WAKE_OBSERVATION_BYTES}), including duplicated text/structured channels, excluding JSON-RPC framing; at most ${MAX_WAKE_COVERAGE_IDS} rung ids, never truncated. Excess or primary message/presence damage refuses. Auxiliary activity/directory uncertainty follows the unchanged native wake law, not proof every auxiliary record was readable. Freshly observe on activation, restart, pending resolution and bounded-wait expiry, since a peek, a replay or an empty read emits no ledger change. Recheck binding/access at external send admission; this cut is not lasting authority. Not exposed by the hosted peer.`,
  parameters: ObserveWakeRequest,
  success: WakeObservation,
  failure: Failure,
})
  .annotateMerge(Lookup)
  .annotate(Tool.Strict, true);

export const CheckWakeBinding = Tool.make("bus_check_wake_binding", {
  description: `Internal loopback check of a complete captured native holding, not mail observation or subscription authority by itself. Returns binding and observationCut only after current session/runtime/local-installation/history/run checks. Ordinary renewal preserves the run; leave/rejoin, takeover, replay, runtime or history change refuses the captured binding. No mail, cursor, activity or mute eligibility is read; no state, native marks, hooks or waiters change. Already captured notices are not invalidated by later read, mute, inactivity or oversized unread backlog. Primary presence damage or unavailable authority refuses, never substitutes a new binding. Complete arguments and duplicated text/structured result carrier each fit ${MAX_WAKE_OBSERVATION_BYTES} UTF-8 JSON bytes, excluding JSON-RPC framing. A later cross-machine change can race this cut; external sends must also pass current grants, finite lease and callback checks. Not exposed by the hosted peer.`,
  parameters: CheckWakeBindingRequest,
  success: WakeBindingCheck,
  failure: Failure,
})
  .annotateMerge(Lookup)
  .annotate(Tool.Strict, true);

// Not read-only: it moves the mark of what the session was woken for.
export const Wake = Tool.make("bus_wake", {
  description: `For agent-bus's Claude Code hook, which wakes the session; sessions don't call this. Waits up to ${MAX_WAIT_SECONDS} seconds for previously unwoken mail to an address the session joined as Claude from this bus installation, and returns those addresses. A compact hook uses fresh to ring unchanged unread mail again and exits after its first nonempty response. Returns no message bodies and acknowledges no mail; a newer call from the same session ends this one.`,
  parameters: WakeInput,
  success: Woken,
  failure: Failure,
}).annotateMerge(Local);

export const Owned = Tool.make("bus_owned_addresses", {
  description:
    "For native compact recovery hooks, or direct read-only recovery of lost join context: list all latest joined addresses held by the exact session and runtime, ordered by address. These are session-level holdings, not inbox assignments to your role; use only your assigned address. This is not a wake, mail check or ownership claim. Returns no session values, notes or guidance bodies. Changes no cursor, activity, hook observation, waiter or wake mark. Later ownership refusals remain authoritative.",
  parameters: OwnedInput,
  success: OwnedAddresses,
  failure: Failure,
}).annotateMerge(Lookup);

export const ListPeers = Tool.make("bus_peers", {
  description:
    "List the peers currently joined to the bus, with their addresses, runtimes, topics, machines and notes, ordered by address. Stored session claims and wake destinations are not returned. A preset over bus_run_query's peers at the current commit.",
  success: Peers,
  failure: Failure,
}).annotateMerge(Lookup);

export const History = Tool.make("bus_history", {
  description:
    "Past messages, newest last: without query, the newest limit messages; with query, the best full-text matches. Filter by a participant address. Does not change what is unread. Returns the full body and other inbox fields without recorded origin. For origin, call bus_run_query with name 'messages' and args {ids:[id]}. This preset reads history or search at one commit but does not return its snapshot; use bus_run_query for snapshots, paging and completeness.",
  parameters: HistoryInput,
  success: Messages,
  failure: Failure,
}).annotateMerge(Lookup);

export const Query = Tool.make("bus_query", {
  description: `Run one read-only SPARQL SELECT over the bus ledger at one commit t (head by default) and return its bindings. No FROM, GRAPH or SERVICE; updates and other query forms are refused. Rows are bindings, not messages. At most ${MAX_SPARQL_ROWS} rows and ${MAX_ENVELOPE_BYTES} bytes: complete is false when a cap cut the result. Prefixes bus:, xsd:, rdf: and f: are predeclared; bus_queries describes the graph. Prefer bus_run_query's saved queries.`,
  parameters: SparqlInput,
  success: SparqlResult,
  failure: Failure,
}).annotateMerge(Lookup);

export const RunQuery = Tool.make("bus_run_query", {
  description: `Run one saved query from the catalogue (bus_queries lists them, with argument and row schemas) at one commit t, and return one page. Pass next back as cursor, with the same name and args, for the following page at the same t (search continues the ranking of its first page while the bus holds it: see its note and selection). exhausted means no page follows; complete means exhausted with every record read, which ranked and predicate-only queries never claim. Whole rows fit in at most ${MAX_ENVELOPE_BYTES} UTF-8 JSON bytes by default, or in maxPageBytes when supplied. The call has ${SAVED_QUERY_DEADLINE_SECONDS} seconds, including waiting for a query permit.`,
  parameters: SavedQueryInput,
  success: QueryEnvelope,
  failure: Failure,
}).annotateMerge(Lookup);

export const Queries = Tool.make("bus_queries", {
  description:
    "List the saved-query catalogue for bus_run_query: each operation's purpose, unit, paging, completeness note, argument and row JSON Schemas and an example, with the ledger's incarnation and head t, and the raw SPARQL vocabulary for bus_query.",
  success: CatalogueResult,
  failure: Failure,
}).annotateMerge(Lookup);

export const Leave = Tool.make("bus_leave", {
  description: "Leave the bus; peers stop seeing you and the bus stops waking you.",
  parameters: LeaveInput,
  success: Left,
  failure: Failure,
}).annotateMerge(Local);
