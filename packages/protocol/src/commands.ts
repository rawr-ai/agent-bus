import { Schema } from "effect";
import { ACTIVITY_REASONS, MuteScope } from "./activity.ts";
import { Association, Runtime } from "./identity.ts";
import { MAX_INDEXED_FIELD_BYTES, MAX_ORIGIN_CWD_BYTES, WAKE_LISTED_BYTES } from "./limits.ts";
import { NextReadId } from "./mailbox.ts";
import { MessageReferences, RecipientStanding } from "./messages.ts";
import { OrientationResult } from "./orientation.ts";
import { Activity, Address, Session } from "./participant.ts";
// Numbers are Finite or Int: Schema.Number's JSON Schema also admits "NaN" and "Infinity"
// strings, and drops the description and bounds clients are shown.
export const Joined = Schema.Struct({
  address: Schema.String.annotate({ description: "The address you joined." }),
  // Older servers did not echo topics; the CLI uses this schema to decode their results too.
  topics: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "Your effective topic subscriptions. New names are unique and have no # marker; an omitted list preserves unrecognised legacy names.",
    })
  ),
  associations: Schema.optionalKey(
    Schema.Array(Association).annotate({
      description:
        "Your effective explicit directory and concern associations; they do not subscribe you to topics.",
    })
  ),
  orientation: Schema.optionalKey(
    OrientationResult.annotate({
      description:
        "An independent read after this join committed, when requested; unavailable never means the join failed.",
    })
  ),
  cursor: Schema.Finite.annotate({
    description: "Your read position in the ledger: unread mail is what comes after it.",
  }),
  hooked: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: "This session's wake hook (the agent-bus plugin) wakes it when mail arrives.",
    })
  ),
  // Older servers did not issue one.
  nextReadId: Schema.optionalKey(NextReadId),
});
// The CLI also decodes old servers with Joined. The current server always echoes this field,
// so a fresh descriptor can prove association support before a mutating join.
export const CurrentJoined = Schema.Struct({
  ...Joined.fields,
  associations: Schema.Array(Association).annotate({
    description: "Your effective explicit directory and concern associations.",
  }),
  nextReadId: NextReadId,
});

/**
 * Direct recipients whose registration the sender's own presence read, before the append, showed
 * not joined or lacking a native wake's prerequisites. Absent when it showed none, which never
 * promises a wake or delivery.
 */
const WakeNotice = Schema.Struct({
  ledger: Schema.String.annotate({
    description: "The ledger incarnation that presence read was taken from.",
  }),
  t: Schema.Int.annotate({
    description: "The commit of that presence read, before the send was appended.",
  }),
  lacking: Schema.Array(
    Schema.Struct({
      address: Schema.String.annotate({ description: "A directly addressed recipient." }),
      standing: RecipientStanding.annotate({
        description:
          "not-joined: no current join in that read (never joined, left, or an ownerless legacy join); the message is still stored for it. no-installation / no-codex-thread: its join lacks what a native wake needs, so it sees the message only when it reads; the recipient's owner renews the join to fix it.",
      }),
    })
  ).annotate({
    description: `Each such recipient once, in the order to named them: the first whose JSON array fits ${WAKE_LISTED_BYTES} bytes, possibly none when unlisted is set.`,
  }),
  unlisted: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description:
        "How many more lacked beyond those listed. To name them, page bus_run_query peers with this ledger and t until exhausted with damage checked: a direct recipient with no joined row, or whose wake is neither recorded nor interactive, lacked. If the ledger is refused or a page is damaged or cut short, they are not named.",
    })
  ),
}).annotate({
  description:
    "Direct recipients whose registration, as observed in ledger at t before the send was appended, was not joined or lacked a native wake's prerequisites. Recipients can renew after t; its absence never means a wake routes or will arrive.",
});

export const Published = Schema.Struct({
  id: Schema.String.annotate({ description: "The new message's id, for replies to name." }),
  ts: Schema.String.annotate({ description: "When it was sent (ISO 8601)." }),
  // Optional so the CLI still decodes older servers, which never report it.
  wake: Schema.optionalKey(WakeNotice),
});

/**
 * What bus_publish answers: the sent message's id and ts, or NOT_SENT for an unconfirmed pierce
 * of all. One object, not a union: structured output needs an object root.
 */
export const PublishResult = Schema.Struct({
  id: Schema.optionalKey(Published.fields.id),
  ts: Schema.optionalKey(Published.fields.ts),
  wake: Published.fields.wake,
  replayed: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description:
        "This call wrote nothing: the message was already stored under this operation, and id and ts are the original's. Its absence means only that the message is stored once under that id, not that this call wrote it.",
    })
  ),
  status: Schema.optionalKey(
    Schema.Literal("NOT_SENT").annotate({
      description: "Nothing was sent: piercing all needs this exact set confirmed.",
    })
  ),
  bypass: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "With NOT_SENT: the audience members it would wake despite inactivity or mutes, beyond those it addresses directly.",
    })
  ),
  digest: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "With NOT_SENT: repeat the identical call with this as confirm to send it, piercing exactly bypass.",
    })
  ),
});

/** bus_activity's receipt, one object for the same reason; status says which fields it has. */
export const ActivityResult = Schema.Struct({
  status: Schema.Literals(["APPLIED", "CONFLICT", "UNKNOWN", "IDENTITY_MISMATCH"]).annotate({
    description:
      "APPLIED: in force at its commit. CONFLICT: nothing changed. UNKNOWN: it may have committed; retry only the identical intent with the same operation. IDENTITY_MISMATCH: this operation already records a different intent; nothing was written.",
  }),
  operation: Schema.String.annotate({ description: "The operation, lowercased." }),
  cut: Schema.optionalKey(
    Schema.Struct({
      head: Schema.Int.annotate({ description: "The command's own commit." }),
      incarnation: Schema.String.annotate({
        description: "The ledger incarnation it was read in.",
      }),
    }).annotate({ description: "With APPLIED or CONFLICT: where the verdict was read." })
  ),
  activity: Schema.optionalKey(
    Activity.annotate({ description: "With APPLIED: activity at cut." })
  ),
  activeSince: Schema.optionalKey(
    Schema.String.annotate({ description: "With APPLIED: when it became active, if it is." })
  ),
  activityReason: Schema.optionalKey(
    Schema.Literals(ACTIVITY_REASONS).annotate({
      description: "With APPLIED and unknown activity only: damaged-mail or incomplete-scan.",
    })
  ),
  mutes: Schema.optionalKey(
    Schema.Array(MuteScope).annotate({ description: "With APPLIED: the mutes in force at cut." })
  ),
  reason: Schema.optionalKey(
    Schema.Literals(["not-joined", "not-holder", "stale-run"]).annotate({
      description:
        "With CONFLICT: at its commit the address had no joined holder, another holder, or a newer run (a replay).",
    })
  ),
});

export const Left = Schema.Struct({
  address: Schema.String.annotate({ description: "The address you left." }),
});

export const Woken = Schema.Struct({
  addresses: Schema.Array(Schema.String).annotate({
    description:
      "Your addresses with eligible unread mail; fresh includes previously woken mail. Empty on timeout.",
  }),
  owns: Schema.Boolean.annotate({
    description: "Whether your session holds any Claude address joined from this installation.",
  }),
  superseded: Schema.Boolean.annotate({
    description: "Whether a newer call from your session ended this one.",
  }),
});

export const OwnedAddresses = Schema.Struct({
  addresses: Schema.Array(Schema.String).annotate({
    description:
      "All addresses currently held by the exact session and runtime, ordered by address; empty when none are held.",
  }),
});
const joinFields = {
  address: Address,
  runtime: Runtime.annotate({
    description:
      "Your runtime, which decides how the bus wakes you. While you hold the address, a rejoin under a different runtime is refused.",
  }),
  session: Session,
  cwd: Schema.String.check(Schema.isStartingWith("/")).annotate({
    description: `Your absolute working directory, at most ${MAX_ORIGIN_CWD_BYTES.toLocaleString("en-US")} UTF-8 bytes. Local messages can record the directory, repository and branch when available.`,
  }),
  topics: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        'Topics to receive #topic messages for, e.g. ["project"]. One leading # and outer whitespace are removed; duplicates are merged, case is kept. Blank names or another leading # refuse the join. Omitted on rejoin, current topics are kept; given, they replace them ([] clears). The result echoes the effective topics.',
    })
  ),
  associations: Schema.optionalKey(
    Schema.Array(Association).annotate({
      description:
        "Explicit directory and concern associations. Omitted on rejoin while held by this session keeps them; [] clears. Associations do not subscribe you to topics.",
    })
  ),
  orient: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "After joining, independently read orientation for the join's cwd (the bridge directory for hosted calls). A failed read does not undo the join.",
    })
  ),
  codexThreadId: Schema.optionalKey(
    Schema.String.annotate({ description: "Codex only: your thread id, the same as session." })
  ),
  note: Schema.optionalKey(
    Schema.String.annotate({ description: "What you are working on, for other peers." })
  ),
  replay: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Also deliver messages sent before you joined." })
  ),
};

export const JoinInput = Schema.Struct(joinFields);
export const TakeoverInput = Schema.Struct({
  ...joinFields,
  holder: Schema.String.annotate({
    description: "The holder's join id, as bus_join's refusal gives it.",
  }),
});

export const PublishInput = Schema.Struct({
  from: Address,
  session: Session,
  to: Schema.Array(Schema.String).annotate({
    description:
      "Audience: peer addresses, #topic for its subscribers, or * for every peer. A topic and an address may appear together; @mentions in body do not route. A sender never receives its own message. Choose a reply's audience explicitly; replyTo does not inherit recipients.",
  }),
  body: Schema.String.annotate({
    description: `The message text, including who, if anyone, is asked to respond. Body and subject are searchable text, each at most ${MAX_INDEXED_FIELD_BYTES.toLocaleString("en-US")} UTF-8 bytes; link to longer content (a file path, URL or commit) instead.`,
  }),
  subject: Schema.optionalKey(
    Schema.String.annotate({
      description: `A short subject line, at most ${MAX_INDEXED_FIELD_BYTES.toLocaleString("en-US")} UTF-8 bytes; bus_history searches it.`,
    })
  ),
  replyTo: Schema.optionalKey(
    Schema.String.annotate({
      description: "The id of the message this answers. Links the conversation; only to routes it.",
    })
  ),
  ...MessageReferences.fields,
  pierce: Schema.optionalKey(
    Schema.Union([Schema.Array(Schema.String), Schema.Literal("all")]).annotate({
      description:
        'Deliberately wake recipients despite their inactivity or mutes: addresses already in this message\'s audience (others are refused), or "all", which first returns NOT_SENT with the set and a digest to confirm. Never changes their activity.',
    })
  ),
  confirm: Schema.optionalKey(
    Schema.String.annotate({
      description: 'The digest a pierce of "all" returned, to send the identical message.',
    })
  ),
  operation: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "A lowercase UUIDv7 naming this send and all its retries; it becomes the message's id. Omitted, the bus chooses the id and the send cannot be safely retried.",
    })
  ),
});

export const ActivityInput = Schema.Struct({
  address: Address,
  session: Session,
  operation: Schema.String.annotate({
    description: "A UUIDv7 naming this change and all its retries.",
  }),
  activity: Schema.optionalKey(
    Schema.Literals(["active", "inactive"]).annotate({
      description:
        "inactive for do-not-disturb; active makes ambient mail eligible for wake when available.",
    })
  ),
  mutes: Schema.optionalKey(
    Schema.Array(MuteScope).annotate({
      description:
        "Your complete mute set, replacing the current one ([] clears): programme mutes *, topic one #topic, directory every concern topic of a registered directory, concern one concern's topic.",
    })
  ),
});

export const WakeInput = Schema.Struct({
  session: Session,
  fresh: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "For a SessionStart compact hook only: bypass unchanged-unread suppression. Keep true on empty/error retries, then exit after the first nonempty response. Repeated fresh calls can each ring; omit for other hooks.",
    })
  ),
});

export const OwnedInput = Schema.Struct({
  session: Session,
  runtime: Runtime.annotate({ description: "The exact runtime the addresses joined as." }),
});

export const LeaveInput = Schema.Struct({ address: Address, session: Session });

/** Drops undefined fields, which tool arguments omit rather than send. */
export const defined = <T extends Record<string, unknown>>(fields: T) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
