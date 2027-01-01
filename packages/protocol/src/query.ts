import { Schema } from "effect";
import { ACTIVITY_REASONS, MuteScope } from "./activity.ts";
import { Runtime } from "./identity.ts";
import { WakeStanding } from "./messages.ts";
import { Activity } from "./participant.ts";

/** `bus_history`'s default number of messages. */
export const DEFAULT_HISTORY_LIMIT = 50;

/** The ordinary UTF-8 JSON cap on query and orientation results, including a join that requests it. */
export const MAX_ENVELOPE_BYTES = 65_536;
/** A caller may spend up to eight ordinary pages on the entire latest history window. */
export const MAX_HISTORY_PAGE_BYTES = 524_288;
export const MAX_QUERY_LENGTH = 32_768;
/** The most rows a raw query returns; one more is fetched to tell whether more exist. */
export const MAX_SPARQL_ROWS = 500;

/** Saved-query identifiers, in discovery order, independent of their execution. */
export const SavedQuery = {
  history: "history",
  messages: "messages",
  thread: "thread",
  search: "search",
  counts: "counts",
  peers: "peers",
  orientationDirectories: "orientation_directories",
  orientationAssociations: "orientation_associations",
  directorDmVolume: "director-dm-volume",
} as const;
type SavedQueryName = (typeof SavedQuery)[keyof typeof SavedQuery];
export const operationNames: ReadonlyArray<SavedQueryName> = Object.values(SavedQuery);

const QueryName = Schema.String;
const CatalogueVersion = Schema.Int;

/** The common page fields exposed by saved queries and embedded orientation pages. */
export const PageEnvelope = Schema.Struct({
  name: QueryName.annotate({ description: "The saved query that owns this page." }),
  catalogueVersion: CatalogueVersion.annotate({ description: "The query catalogue version." }),
  ledger: Schema.String.annotate({ description: "The ledger incarnation read." }),
  t: Schema.Int.annotate({ description: "The commit read for every row." }),
  currentHeadT: Schema.optionalKey(
    Schema.Int.annotate({ description: "The later observed head, when it moved." })
  ),
  unit: Schema.String.annotate({ description: "The unit represented by one row." }),
  args: Schema.Record(Schema.String, Schema.Unknown).annotate({
    description: "The normalized query arguments.",
  }),
  rows: Schema.Array(Schema.Unknown).annotate({
    description: "Whole rows as described by the saved-query catalogue.",
  }),
  damage: Schema.Literals(["checked", "not-checked"]).annotate({
    description: "Whether entries were checked for damage.",
  }),
  damaged: Schema.Int.annotate({ description: "Damaged units encountered on this page." }),
  damagedAt: Schema.optionalKey(
    Schema.Array(Schema.Int).annotate({
      description: "Known commits of damaged units, when known.",
    })
  ),
  damagedTotal: Schema.Int.annotate({
    description: "Damaged units encountered in this traversal.",
  }),
  exhausted: Schema.Boolean.annotate({ description: "Whether no page follows at this cut." }),
  complete: Schema.Boolean.annotate({
    description: "Whether the declared relation and projection were read without damage.",
  }),
  next: Schema.optionalKey(
    Schema.String.annotate({ description: "The query-owned continuation, when more units remain." })
  ),
  note: Schema.String.annotate({ description: "The query's scope and limits." }),
});

/** Saved-query-only fields remain absent from embedded orientation page schemas. */
export const QueryEnvelope = Schema.Struct({
  ...PageEnvelope.fields,
  name: QueryName,
  catalogueVersion: CatalogueVersion,
  t: PageEnvelope.fields.t.annotate({ description: "The commit every row was read at." }),
  currentHeadT: Schema.optionalKey(
    PageEnvelope.fields.currentHeadT.schema.annotate({
      description: "The head when the page finished, if past t.",
    })
  ),
  unit: PageEnvelope.fields.unit.annotate({ description: "What one row is." }),
  args: PageEnvelope.fields.args.annotate({
    description: "The arguments as run, defaults included.",
  }),
  rows: PageEnvelope.fields.rows.annotate({
    description: "This page's rows, shaped as bus_queries describes for the operation.",
  }),
  damage: PageEnvelope.fields.damage.annotate({
    description:
      "not-checked: counted from graph predicates; damaged stored entries are not detected.",
  }),
  damaged: PageEnvelope.fields.damaged.annotate({
    description: "Unreadable entries passed on this page.",
  }),
  damagedAt: Schema.optionalKey(
    PageEnvelope.fields.damagedAt.schema.annotate({ description: "Their commits, up to 20." })
  ),
  damagedTotal: PageEnvelope.fields.damagedTotal.annotate({
    description: "Unreadable entries passed so far.",
  }),
  exhausted: PageEnvelope.fields.exhausted.annotate({ description: "No page follows at t." }),
  complete: PageEnvelope.fields.complete.annotate({
    description: "Exhausted, and every record in the traversal was read.",
  }),
  next: Schema.optionalKey(
    PageEnvelope.fields.next.schema.annotate({
      description: "Pass as cursor for the next page at the same t.",
    })
  ),
  note: PageEnvelope.fields.note.annotate({
    description: "The operation's scope and labelling limits.",
  }),
  notFound: Schema.optionalKey(Schema.Array(Schema.String)),
  root: Schema.optionalKey(Schema.String),
  members: Schema.optionalKey(Schema.Int),
  missingReplyTargets: Schema.optionalKey(Schema.Array(Schema.String)),
  total: Schema.optionalKey(Schema.Int),
  totals: Schema.optionalKey(
    Schema.Struct({
      directorToCohort: Schema.Int,
      observedTrafficDays: Schema.Int,
      ratio: Schema.NullOr(Schema.Finite),
    })
  ),
  missingJson: Schema.optionalKey(
    Schema.Int.annotate({
      description: "A lower bound on damaged entries in scope: those with no stored JSON at all.",
    })
  ),
  selection: Schema.optionalKey(
    Schema.Struct({
      entries: Schema.Int.annotate({
        description:
          "Entries retained from this traversal's ranking, evaluated once on its first page.",
      }),
      truncated: Schema.Boolean.annotate({
        description: "Whether matches ranked below those entries were left out of the ranking.",
      }),
      expiresAt: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "When the bus stops holding the ranking for this traversal's cursors; present only while one is held.",
        })
      ),
    }).annotate({ description: "Search only: the ranking this traversal pages through." })
  ),
});

export const Peers = Schema.Struct({
  peers: Schema.Array(
    Schema.Struct({
      address: Schema.String.annotate({ description: "The peer's address." }),
      runtime: Runtime.annotate({ description: "The runtime it joined as." }),
      topics: Schema.Array(Schema.String).annotate({
        description: "The topics it receives #topic messages for.",
      }),
      host: Schema.optionalKey(
        Schema.String.annotate({ description: "The machine it joined from." })
      ),
      note: Schema.optionalKey(
        Schema.String.annotate({ description: "What it said it is working on." })
      ),
      // Optional so the CLI still decodes older servers, which never report it.
      wake: Schema.optionalKey(
        WakeStanding.annotate({
          description:
            "What its join records toward a native wake: recorded (prerequisites present, not a checked wake), interactive (no native wake by design), or no-installation / no-codex-thread / no-installation-or-codex-thread (its owner must renew the join).",
        })
      ),
      // Optional so the CLI still decodes older servers, which have no activity.
      activity: Schema.optionalKey(Activity),
      activeSince: Schema.optionalKey(
        Schema.String.annotate({ description: "When it became active, if it is." })
      ),
      activityReason: Schema.optionalKey(
        Schema.Literals(ACTIVITY_REASONS).annotate({
          description: "With unknown activity only: damaged-mail or incomplete-scan.",
        })
      ),
      mutes: Schema.optionalKey(
        Schema.Array(MuteScope).annotate({
          description: "Scopes whose ambient mail does not wake it.",
        })
      ),
    })
  ),
});

export const HistoryInput = Schema.Struct({
  query: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Words to search subjects and bodies for; the best matches, from one evaluation of Fluree's full-text scores, are returned instead of the newest. If the ranking had to be cut and still yields fewer readable messages than limit, the call fails rather than return fewer; when the matches run out, fewer are returned.",
    })
  ),
  participant: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Only messages sent by this, or naming it among their recipients exactly: an address, #topic or *.",
    })
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: `The most messages to return; defaults to ${DEFAULT_HISTORY_LIMIT}.`,
    })
  ),
});

export const SparqlInput = Schema.Struct({
  query: Schema.String.annotate({
    description: `One SPARQL SELECT query, up to ${MAX_QUERY_LENGTH.toLocaleString("en-US")} characters.`,
  }),
  t: Schema.optionalKey(
    Schema.Int.annotate({
      description:
        "The transaction number to read, from 1 to the current head. Defaults to head. Reuse t only within the same ledger history.",
    })
  ),
});

export const SparqlResult = Schema.Struct({
  name: Schema.Literal("sparql"),
  ledger: Schema.String.annotate({ description: "The ledger incarnation read." }),
  t: Schema.Int.annotate({ description: "The commit every row was read at." }),
  currentHeadT: Schema.optionalKey(
    Schema.Int.annotate({ description: "The head when the query finished, if past t." })
  ),
  unit: Schema.Literal("binding"),
  columns: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Array(Schema.String)])
  ).annotate({
    description: "Each variable's datatype, or its datatypes when they vary.",
  }),
  rows: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  complete: Schema.Boolean.annotate({
    description:
      "True when no row or byte cap truncated the provider's answer. External retractions can cause missing rows or incorrect aggregates.",
  }),
  cut: Schema.optionalKey(
    Schema.Literals(["rows", "bytes"]).annotate({
      description: "The server cap that stopped the result: more rows exist.",
    })
  ),
  limitReached: Schema.optionalKey(
    Schema.Literal(true).annotate({
      description: "The query's own LIMIT was reached; more solutions may exist.",
    })
  ),
  note: Schema.String,
});

export const SavedQueryInput = Schema.Struct({
  name: Schema.Literals(operationNames).annotate({ description: "The saved query to run." }),
  args: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Unknown).annotate({
      description: "Its arguments, as bus_queries describes them; unknown keys are refused.",
    })
  ),
  ledger: Schema.optionalKey(
    Schema.String.annotate({
      description: "Refuse unless this is still the ledger incarnation being read.",
    })
  ),
  t: Schema.optionalKey(
    Schema.Int.annotate({
      description:
        "The transaction number in this history, from 1 to the current head. Defaults to the cursor's t or the head.",
    })
  ),
  cursor: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Pass next unchanged. The bus checks the commit at t. If the cursor predates commit verification or the history changed, start a new traversal.",
    })
  ),
  maxPageBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
      .check(Schema.isLessThanOrEqualTo(MAX_HISTORY_PAGE_BYTES))
      .annotate({
        description: `Logical UTF-8 JSON ceiling. Values above ${MAX_ENVELOPE_BYTES} require a first unpinned, unfiltered backward message history page.`,
      })
  ),
});

export const CatalogueResult = Schema.Struct({
  catalogueVersion: Schema.Int,
  ledger: Schema.String,
  headT: Schema.Int,
  operations: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      purpose: Schema.String,
      unit: Schema.String,
      paging: Schema.Literals(["keyset", "offset", "none"]),
      coverage: Schema.Literals(["entries", "ranked", "predicates"]),
      note: Schema.String,
      args: Schema.Record(Schema.String, Schema.Unknown),
      row: Schema.Record(Schema.String, Schema.Unknown),
      example: Schema.Struct({
        name: Schema.String,
        args: Schema.Record(Schema.String, Schema.Unknown),
      }),
    })
  ),
  raw: Schema.Struct({
    tool: Schema.Literal("bus_query"),
    prefixes: Schema.Record(Schema.String, Schema.String),
    predicates: Schema.Array(Schema.String),
    maxRows: Schema.Int,
    maxQueryLength: Schema.Int,
    note: Schema.String,
  }),
});
