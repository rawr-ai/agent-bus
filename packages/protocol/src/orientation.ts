import { Schema } from "effect";
import { OrientationId } from "./identity.ts";
import { PageEnvelope } from "./query.ts";

const Nonempty = Schema.String.check(Schema.isMinLength(1));
const UuidV7 = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
);
export const OperationId = UuidV7.annotate({
  description: "A globally unique UUIDv7 for this operation and all its retries.",
});
const RevisionId = UuidV7.annotate({ description: "The UUIDv7 of an immutable revision." });
const NotificationId = UuidV7.annotate({
  description: "The UUIDv7 of the original ordinary notification.",
});

const Reference = Schema.Struct({
  label: Nonempty.annotate({ description: "What this authoritative reference identifies." }),
  target: Nonempty.annotate({ description: "Its URL or repository-relative path." }),
});

const Concern = Schema.Struct({
  id: OrientationId.annotate({ description: "The concern's stable id within this directory." }),
  name: Nonempty.annotate({ description: "The concern's name." }),
  topic: Nonempty.annotate({ description: "The topic used to notify this concern's subscribers." }),
  description: Schema.optionalKey(
    Schema.String.annotate({ description: "What the concern covers." })
  ),
  references: Schema.optionalKey(
    Schema.Array(Reference).annotate({ description: "Authoritative references in reading order." })
  ),
});

export const Directory = Schema.Struct({
  id: OrientationId.annotate({ description: "The directory's stable id." }),
  name: Nonempty.annotate({ description: "The repository or programme's name." }),
  aliases: Schema.Array(Nonempty)
    .check(Schema.isMaxLength(8))
    .annotate({ description: "Up to eight explicit absolute checkout paths." }),
  concerns: Schema.Array(Concern)
    .check(Schema.isMaxLength(20))
    .annotate({ description: "Up to twenty explicitly defined concerns." }),
  description: Schema.optionalKey(
    Schema.String.annotate({ description: "What this directory covers." })
  ),
  references: Schema.optionalKey(
    Schema.Array(Reference).annotate({ description: "Authoritative references in reading order." })
  ),
});
export type Directory = typeof Directory.Type;

export const BulletinScope = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("programme").annotate({ description: "Bus-wide programme guidance." }),
  }),
  Schema.Struct({
    kind: Schema.Literal("concern").annotate({ description: "One registered concern." }),
    directory: OrientationId.annotate({ description: "The containing directory's id." }),
    concern: OrientationId.annotate({ description: "The registered concern's id." }),
  }),
]);
export type BulletinScope = typeof BulletinScope.Type;

export const DirectoryUpdate = Schema.Struct({
  from: Nonempty.annotate({ description: "Your joined publisher address." }),
  session: Schema.optionalKey(
    Schema.String.annotate({ description: "The publisher address's session id." })
  ),
  operation: OperationId,
  expected: Schema.NullOr(RevisionId).annotate({
    description:
      "The exact current revision, or null only when this directory has never been registered.",
  }),
  directory: Directory.annotate({ description: "The complete replacement directory definition." }),
  audience: Schema.Array(Nonempty)
    .check(Schema.isMinLength(1))
    .annotate({ description: "Nonempty explicit addresses, #topics or * to notify once." }),
});
export type DirectoryUpdate = typeof DirectoryUpdate.Type;

export const BulletinUpdate = Schema.Struct({
  from: Nonempty.annotate({ description: "Your joined publisher address." }),
  session: Schema.optionalKey(
    Schema.String.annotate({ description: "The publisher address's session id." })
  ),
  operation: OperationId,
  expected: Schema.NullOr(RevisionId).annotate({
    description: "The exact current revision, or null only for a first publication.",
  }),
  scope: BulletinScope.annotate({
    description: "The programme or an explicitly registered concern.",
  }),
  action: Schema.Literals(["publish", "withdraw"]).annotate({
    description: "Publish a replacement or retain a withdrawal tombstone.",
  }),
  body: Schema.optionalKey(
    Schema.String.annotate({ description: "Required on publication; at most 4,096 UTF-8 bytes." })
  ),
  expiresAt: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Optional UTC expiry, with at most millisecond precision, normalized to an instant.",
    })
  ),
  recipients: Schema.optionalKey(
    Schema.Array(Nonempty).annotate({
      description:
        "Concern publication only: deliberately named direct recipients in addition to its registered topic.",
    })
  ),
});
export type BulletinUpdate = typeof BulletinUpdate.Type;

const Provenance = {
  publisher: Nonempty.annotate({ description: "The address that wrote this revision." }),
  publishedAt: Nonempty.annotate({ description: "The time the original revision was written." }),
  notification: NotificationId,
  audience: Schema.Array(Nonempty).annotate({ description: "The original notification audience." }),
};

/** Directory fields returned to the caller, including the original provenance. */
export const DirectoryValue = Schema.Struct({
  kind: Schema.Literal("directory").annotate({
    description: "This record is a directory revision.",
  }),
  directory: Directory.annotate({ description: "The complete designated directory." }),
  ...Provenance,
});
export const OrientRequest = Schema.Struct({
  directory: Schema.optionalKey(
    OrientationId.annotate({ description: "Select this directory by its stable id." })
  ),
  cwd: Schema.optionalKey(
    Schema.String.annotate({
      description: "Discover directory candidates containing this absolute checkout path.",
    })
  ),
  concern: Schema.optionalKey(
    OrientationId.annotate({ description: "Include this registered concern's full bulletin." })
  ),
  t: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Read this historical ledger commit; defaults to the current head.",
    })
  ),
  candidateCursor: Schema.optionalKey(
    Schema.String.annotate({
      description: "Continue directory candidate discovery at its original cut.",
    })
  ),
});
export type OrientRequest = typeof OrientRequest.Type;

export const OrientationRecovery = Schema.Union([
  Schema.Struct({
    tool: Schema.Literal("bus_orient").annotate({
      description: "Repeat the read-only orientation call.",
    }),
    input: OrientRequest.annotate({ description: "The read-only request to retry." }),
  }),
  Schema.Struct({
    tool: Schema.Literal("bus_run_query").annotate({
      description: "Read the specified saved-query page.",
    }),
    input: Schema.Struct({
      name: Schema.Literals(["orientation_directories", "orientation_associations"]).annotate({
        description: "The query that owns this continuation or recovery traversal.",
      }),
      args: Schema.Record(Schema.String, Schema.Unknown).annotate({
        description: "The query arguments.",
      }),
      t: Schema.Int.annotate({ description: "The original ledger cut." }),
      cursor: Schema.optionalKey(
        Schema.String.annotate({ description: "The unconsumed query cursor, when continuing." })
      ),
    }).annotate({ description: "The saved-query request at the same cut." }),
  }),
]);
export type OrientationRecovery = typeof OrientationRecovery.Type;

const BulletinView = Schema.Struct({
  state: Schema.Literals(["CURRENT", "EXPIRED", "WITHDRAWN", "MISSING"]).annotate({
    description:
      "Designation and freshness at the evaluation time; expiry does not replace a revision.",
  }),
  revision: Schema.optionalKey(RevisionId),
  publisher: Schema.optionalKey(
    Nonempty.annotate({ description: "The original publisher address." })
  ),
  publishedAt: Schema.optionalKey(
    Nonempty.annotate({ description: "When the revision was written." })
  ),
  notification: Schema.optionalKey(NotificationId),
  audience: Schema.optionalKey(
    Schema.Array(Nonempty).annotate({ description: "The original notification audience." })
  ),
  body: Schema.optionalKey(
    Schema.String.annotate({ description: "The full bulletin body when selected." })
  ),
  expiresAt: Schema.optionalKey(
    Schema.String.annotate({ description: "The optional UTC expiry." })
  ),
});

const Cut = Schema.Struct({
  head: Schema.Int.annotate({ description: "The ledger commit at this observation." }),
  incarnation: Nonempty.annotate({ description: "The ledger incarnation at this observation." }),
});
const NotificationReceipt = Schema.Struct({
  id: NotificationId,
  ts: Nonempty.annotate({ description: "When the original notification was written." }),
  from: Nonempty.annotate({ description: "Its original sender address." }),
  to: Schema.Array(Nonempty).annotate({ description: "Its original audience." }),
  kind: Schema.Literal("message").annotate({ description: "An ordinary notification message." }),
  body: Schema.String.annotate({ description: "The original notification text." }),
  subject: Schema.optionalKey(
    Schema.String.annotate({ description: "The original subject line." })
  ),
  origin: Schema.optionalKey(
    Schema.Struct({
      host: Schema.String.annotate({ description: "The original publisher's machine." }),
      cwd: Schema.optionalKey(
        Schema.String.annotate({ description: "The original working directory, when known." })
      ),
      repo: Schema.optionalKey(
        Schema.String.annotate({ description: "The original repository, when known." })
      ),
      branch: Schema.optionalKey(
        Schema.String.annotate({ description: "The original branch, when known." })
      ),
    }).annotate({ description: "Original descriptive provenance, not retry identity." })
  ),
});
export const WriteResult = Schema.Struct({
  status: Schema.Literals(["APPLIED", "IDENTITY_MISMATCH", "CONFLICT", "UNKNOWN"]).annotate({
    description:
      "APPLIED means the witness matches this intent; UNKNOWN may still have committed and must retain the same operation id for retry.",
  }),
  operation: OperationId,
  expected: Schema.NullOr(RevisionId).annotate({
    description: "The expectation supplied for this operation.",
  }),
  revision: Schema.optionalKey(RevisionId),
  notification: Schema.optionalKey(
    NotificationReceipt.annotate({ description: "The immutable original notification receipt." })
  ),
  current: Schema.optionalKey(
    Schema.NullOr(RevisionId).annotate({
      description: "The different designation observed for a conflict.",
    })
  ),
  cut: Schema.optionalKey(
    Cut.annotate({ description: "The observation cut for the outcome, when established." })
  ),
});

export const OrientationResult = Schema.Struct({
  status: Schema.Literals(["COMPLETE", "INCOMPLETE", "UNAVAILABLE"]).annotate({
    description:
      "Aggregate completeness: unavailable may retain valid same-cut sections, including programme guidance.",
  }),
  cut: Schema.optionalKey(Cut.annotate({ description: "The ledger cut shared by the result." })),
  currentHeadT: Schema.optionalKey(
    Schema.Int.annotate({ description: "The later observed head, when it moved." })
  ),
  evaluatedAt: Schema.optionalKey(
    Schema.String.annotate({ description: "When expiry was evaluated." })
  ),
  catalogueVersion: Schema.optionalKey(
    Schema.Int.annotate({ description: "The separate saved-query catalogue version." })
  ),
  programme: Schema.optionalKey(
    BulletinView.annotate({ description: "The designated programme bulletin." })
  ),
  selection: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literals(["SELECTED", "UNRESOLVED", "AMBIGUOUS", "MISSING"]).annotate({
        description: "The directory selection outcome.",
      }),
      basis: Schema.Literals(["none", "alias", "explicit"]).annotate({
        description: "How the selection was established.",
      }),
      directory: Schema.optionalKey(
        Schema.String.annotate({ description: "The selected or missing directory id." })
      ),
    }).annotate({ description: "Directory selection and its basis." })
  ),
  directory: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String.annotate({ description: "The designated directory revision." }),
      value: DirectoryValue.annotate({
        description: "The full directory and original provenance.",
      }),
    }).annotate({ description: "The selected directory, when resolved." })
  ),
  concern: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String.annotate({ description: "The selected concern id." }),
      state: Schema.Literals(["REGISTERED", "UNRESOLVED"]).annotate({
        description: "Whether this concern is registered at the cut.",
      }),
      bulletin: Schema.optionalKey(
        BulletinView.annotate({ description: "The selected concern's full bulletin." })
      ),
    }).annotate({ description: "The selected concern and its full bulletin." })
  ),
  summaries: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        concern: Schema.String.annotate({ description: "The summarized concern id." }),
        bulletin: BulletinView.annotate({ description: "Its status without the full body." }),
        route: Schema.Struct({
          directory: Schema.String.annotate({ description: "The containing directory id." }),
          concern: Schema.String.annotate({ description: "The concern to select." }),
          t: Schema.Int.annotate({ description: "The original ledger cut." }),
        }).annotate({ description: "Arguments for a same-cut orientation read." }),
      })
    ).annotate({ description: "Other concerns' statuses and same-cut read routes." })
  ),
  subscriptions: Schema.optionalKey(
    Schema.Struct({
      state: Schema.Literal("SEPARATE_QUERY").annotate({
        description: "Subscriptions are not inferred from associations.",
      }),
      query: Schema.Literal("peers").annotate({
        description: "The query that shows subscriptions.",
      }),
      t: Schema.Int.annotate({ description: "The cut to use for that query." }),
    }).annotate({ description: "Where to inspect separately recorded topic subscriptions." })
  ),
  candidates: Schema.optionalKey(
    PageEnvelope.annotate({ description: "Directory candidate page and continuation." })
  ),
  members: Schema.optionalKey(
    PageEnvelope.annotate({
      description: "Resolved explicit association page and continuation.",
    })
  ),
  unresolvedAssociations: Schema.optionalKey(
    PageEnvelope.annotate({
      description: "Explicit dangling references, not registered membership.",
    })
  ),
  reason: Schema.optionalKey(
    Schema.Literals(["DAMAGE", "INADMISSIBLE", "FAULT"]).annotate({
      description: "Why the result is unavailable.",
    })
  ),
  section: Schema.optionalKey(
    Schema.Literals([
      "query",
      "programme",
      "candidates",
      "directory",
      "concern",
      "summaries",
      "associations",
      "result",
    ]).annotate({ description: "The section that could not be established." })
  ),
  message: Schema.optionalKey(
    Schema.String.annotate({ description: "A safe explanation of the unavailable section." })
  ),
  recovery: Schema.optionalKey(
    OrientationRecovery.annotate({
      description: "A read-only recovery route, retaining the cut when known.",
    })
  ),
});
