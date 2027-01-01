import { Schema } from "effect";
import { Runtime } from "./identity.ts";
import { MAX_WAIT_SECONDS } from "./limits.ts";

/** Bounds complete input arguments and the duplicated MCP result carrier, never a prefix. */
export const MAX_WAKE_OBSERVATION_BYTES = 65_536;
export const MAX_WAKE_COVERAGE_IDS = 1024;

const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Identity = Schema.String.check(Schema.isMinLength(1));

/** Native holding identity; unrelated to any external subscription principal. */
export const WakeBinding = Schema.Struct({
  address: Identity.annotate({ description: "The exact currently held address." }),
  session: Identity.annotate({
    description: "Its current native owner session, never an external account principal.",
  }),
  runtime: Runtime.annotate({ description: "The runtime recorded by this holding." }),
  installation: Identity.annotate({ description: "The local installation recorded by its join." }),
  incarnation: Identity.annotate({
    description:
      "The ledger history this binding belongs to; never reinterpret positions across histories.",
  }),
  run: Identity.annotate({
    description:
      "The first join id of this run, preserved only by ordinary same-runtime owner renewal.",
  }),
});
export type WakeBinding = typeof WakeBinding.Type;

/** Caller-retained evidence of captured wakes, scoped to exactly one native holding. */
export const WakeCoverage = Schema.Struct({
  binding: WakeBinding.annotate({ description: "The exact native holding this evidence covers." }),
  cursor: Position.annotate({
    description: "The mailbox read position when this evidence was captured, not an Events cursor.",
  }),
  rung: Schema.Array(Identity).check(Schema.isMaxLength(MAX_WAKE_COVERAGE_IDS)).annotate({
    description: "Every captured eligible message id still unread, unique, with no truncation.",
  }),
});
export type WakeCoverage = typeof WakeCoverage.Type;

export const CheckWakeBindingRequest = Schema.Struct({
  address: Identity.annotate({
    description: "The exact address whose captured holding is being checked.",
  }),
  session: Schema.optionalKey(
    Schema.String.annotate({
      description: "Its native owner session; missing, blank or placeholder values refuse.",
    })
  ),
  expectedBinding: WakeBinding.annotate({
    description:
      "The complete captured holding to validate, never permission to adopt a successor.",
  }),
});
export type CheckWakeBindingRequest = typeof CheckWakeBindingRequest.Type;

export const ObserveWakeRequest = Schema.Struct({
  address: Identity.annotate({
    description:
      "The exact address to observe, owned by session and joined from this installation.",
  }),
  session: Schema.optionalKey(
    Schema.String.annotate({
      description: "The native owner session; missing, blank or placeholder values refuse.",
    })
  ),
  expectedBinding: Schema.optionalKey(
    WakeBinding.annotate({
      description: "Refuse rather than silently rebind when any native holding identity changed.",
    })
  ),
  previousCoverage: Schema.optionalKey(
    WakeCoverage.annotate({
      description:
        "Previously captured complete caller-retained coverage; not advanced by this call.",
    })
  ),
  maxResultBytes: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: 128, maximum: MAX_WAKE_OBSERVATION_BYTES })
    ).annotate({
      description:
        "Optional smaller complete UTF-8 MCP result-carrier budget, including text and structured channels, excluding JSON-RPC framing. Overflow refuses; never truncates coverage.",
    })
  ),
  timeoutSeconds: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: MAX_WAIT_SECONDS })).annotate({
      description: `Bounded wait for eligible news, 0 to ${MAX_WAIT_SECONDS} seconds; default 0. Expiry performs a fresh observation because a peek, a replay or an empty read emits no ledger change.`,
    })
  ),
});
export type ObserveWakeRequest = typeof ObserveWakeRequest.Type;

export const WakeBindingCheck = Schema.Struct({
  binding: WakeBinding.annotate({
    description: "The validated native holding at this cut.",
  }),
  observationCut: Schema.Struct({
    head: Position.annotate({ description: "The head of the complete presence observation." }),
    incarnation: Identity.annotate({ description: "The ledger history observed." }),
  }).annotate({
    description:
      "The complete presence cut establishing this holding; not a lease or lasting delivery authority.",
  }),
});
export type WakeBindingCheck = typeof WakeBindingCheck.Type;

export const WakeObservation = Schema.Struct({
  ...WakeBindingCheck.fields,
  observationCut: WakeBindingCheck.fields.observationCut.annotate({
    description:
      "One cut for routing, unread messages and wake eligibility; not lasting delivery authority.",
  }),
  ready: Schema.Boolean.annotate({ description: "Eligible unread mail existed at this cut." }),
  news: Schema.Boolean.annotate({
    description:
      "Eligible mail or the read position differs from the supplied coverage. Capture only when ready and news are both true.",
  }),
  latestEligibleAt: Schema.optionalKey(Schema.String).annotate({
    description:
      "Latest eligible message timestamp at this cut, normalized to UTC; absent when not ready.",
  }),
  nextCoverage: Schema.optionalKey(WakeCoverage).annotate({
    description:
      "Complete proposed coverage, not committed by this call. Empty or suppressed observations preserve previousCoverage, including its absence.",
  }),
});
export type WakeObservation = typeof WakeObservation.Type;

export const sameWakeBinding = (a: WakeBinding, b: WakeBinding) =>
  a.address === b.address &&
  a.session === b.session &&
  a.runtime === b.runtime &&
  a.installation === b.installation &&
  a.incarnation === b.incarnation &&
  a.run === b.run;

/** Complete private dispatch message, including the exact decision key and all marks. */
export const MAX_DISPATCH_BYTES = 128 * 1024;

/** Private dispatch only. Possession of a key is never permission to act. */
const dispatchDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const DispatchKey = Schema.Struct({
  binding: WakeBinding,
  joinId: Identity,
  generation: Identity,
  operation: Schema.String.check(Schema.isUUID(7), Schema.isLowercased()),
  action: Schema.Literals(["add", "remove", "resume", "start"]),
  targetDigest: dispatchDigest,
  prior: Schema.NullOr(Identity),
});
export type DispatchKey = typeof DispatchKey.Type;

const queueAction = DispatchKey.fields.action.pick(["add", "remove"]);
export const isQueueAction = Schema.is(queueAction);
export const isIssueAction = Schema.is(DispatchKey.fields.action.pick(["resume", "start"]));

/** Only the original live request can use a new grant. Recovery can only retire it. */
export const DispatchDecision = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("GRANTED"),
    key: DispatchKey,
    marks: Schema.Array(dispatchDigest),
  }),
  Schema.Struct({ status: Schema.Literal("REFUSED") }),
  Schema.Struct({ status: Schema.Literal("UNKNOWN") }),
]);
export type DispatchDecision = typeof DispatchDecision.Type;

export const DispatchReturn = Schema.Struct({
  key: DispatchKey,
  outcome: Schema.Literals(["unused", "confirmed", "unknown"]),
});
export type DispatchReturn = typeof DispatchReturn.Type;

export const sameDispatchKey = (a: DispatchKey, b: DispatchKey) =>
  sameWakeBinding(a.binding, b.binding) &&
  a.joinId === b.joinId &&
  a.generation === b.generation &&
  a.operation === b.operation &&
  a.action === b.action &&
  a.targetDigest === b.targetDigest &&
  a.prior === b.prior;

/** Local intent comes from a current observation, never from a recovered command. */
export const DispatchObservation = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ACTION"),
    action: queueAction,
    marks: Schema.Array(dispatchDigest),
    prior: Schema.NullOr(Identity),
  }),
  Schema.Struct({ status: Schema.Literal("IDLE") }),
  Schema.Struct({ status: Schema.Literal("BLOCKED") }),
  Schema.Struct({ status: Schema.Literal("UNKNOWN") }),
]);
export type DispatchObservation = typeof DispatchObservation.Type;

export const DispatchSettlement = Schema.Struct({
  status: Schema.Literals(["CLOSED", "REFUSED", "UNKNOWN"]),
});
export type DispatchSettlement = typeof DispatchSettlement.Type;

/** One advisory visit. Only a fresh decide can authorize a queue change or daemon command. */
const visitId = DispatchKey.fields.operation;
export const StationVisit = Schema.Struct({
  status: Schema.Literal("VISIT"),
  visit: visitId,
  binding: WakeBinding,
  joinId: Identity,
  // On an early recheck, absence cannot authorize a second post.
  action: Schema.Literals(["add", "recheck", "remove"]),
  prior: DispatchKey.fields.prior,
  marks: Schema.Array(dispatchDigest),
});
export type StationVisit = typeof StationVisit.Type;

/** An observation of the immediately preceding visit, never a read receipt. */
export const VisitReport = Schema.Struct({
  visit: visitId,
  outcome: Schema.Literals([
    "covered",
    "resident",
    "pending",
    "full",
    "deferred",
    "borrow-failed",
    "borrow-deferred",
    "absent",
    "refused",
    "failed",
    "unknown",
    "idle",
  ]),
  // Only the station retains the exact removal receipt.
  posted: Schema.Boolean,
});
export type VisitReport = typeof VisitReport.Type;
export const NextVisit = Schema.Struct({
  method: Schema.Literal("next"),
  wait: Schema.Boolean,
  report: Schema.optionalKey(VisitReport),
});
export type NextVisit = typeof NextVisit.Type;
export const VisitResult = Schema.Union([
  StationVisit,
  Schema.Struct({ status: Schema.Literal("IDLE") }),
  Schema.Struct({ status: Schema.Literal("UNKNOWN") }),
]);
export type VisitResult = typeof VisitResult.Type;

export const DispatchRequest = Schema.Union([
  NextVisit,
  Schema.Struct({ method: Schema.Literal("observe"), binding: WakeBinding, joinId: Identity }),
  Schema.Struct({ method: Schema.Literal("decide"), key: DispatchKey }),
  Schema.Struct({ method: Schema.Literal("retire"), terminal: DispatchReturn }),
]);
export type DispatchRequest = typeof DispatchRequest.Type;

/** Reserve space for the largest terminal before recording intent or opening a guard. */
export const fitsDispatchReturn = (key: DispatchKey) =>
  Buffer.byteLength(
    JSON.stringify({
      method: "retire",
      terminal: { key, outcome: "confirmed" },
    } satisfies DispatchRequest)
  ) <= MAX_DISPATCH_BYTES;

export const DispatchResult = Schema.Union([
  StationVisit,
  DispatchObservation,
  DispatchDecision,
  DispatchSettlement,
]);
export type DispatchResult = typeof DispatchResult.Type;

/** Keep this first sentence stable: an older nudge may still be waiting across a deploy. */
export const nudgeHead = (address: string) =>
  `[agent-bus] New messages for ${JSON.stringify(address)}.`;

/**
 * The turn input that tells a Codex thread it has mail. It carries no text
 * from other sessions (bodies, subjects or sender addresses): a queued item
 * runs as the owner's own input, so their text stays in `bus_read`'s result.
 * The read tool, not each queued turn, describes retry and recovery.
 */
export const formatNudge = (address: string) =>
  `${nudgeHead(address)} Use bus_read unless your task requires keeping mail unread. session=$CODEX_THREAD_ID (shell). Empty or not yours: end this turn quietly.`;
