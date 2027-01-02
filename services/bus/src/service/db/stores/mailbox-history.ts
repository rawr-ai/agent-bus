import { LedgerError } from "@agent-bus/protocol/errors";
import { MessageJson } from "@agent-bus/protocol/messages";
import type {
  LocatedSlice,
  MailboxAdvance,
  MailboxHistoryMethods,
  MailboxHistorySource,
  Pin,
  Slice,
} from "@agent-bus/store/contract";
import { Effect, Schema } from "effect";
import { MAILBOX_WINDOW as READ_WINDOW } from "../../model/policy/mailbox-read";
import { type makeRecipientHints, RECENT_COMMITS } from "../../model/policy/recipient-hints";
import type { makeActivityStore } from "./activity";
import { HISTORY_BATCH_WINDOWS, historyWindows } from "./history-windows";
import { candidateHistory, scanMailboxCandidates } from "./mailbox-candidate-scan";
import {
  advanceEvents,
  assertions,
  candidateEvents,
  changedRoutes,
  mailboxEvents,
  mailboxHistoryEvents,
  messageTypes,
  routingEvents,
} from "./mailbox-projections";
import { decodeCarriers, invalidCarrier, mailboxWindow } from "./mailbox-window";

type MailboxHistoryFactory = (
  source: MailboxHistorySource &
    Pick<ReturnType<typeof makeActivityStore>, "witnessesAt"> & {
      readonly recipients: ReturnType<typeof makeRecipientHints>;
    }
) => MailboxHistoryMethods;

const BUS = "https://rawr.ai/ns/agent-bus#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const iri = (value: string) => ({ "@type": "@id", "@value": value });
const Rows = Schema.Array(
  Schema.Tuple([Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))])
);
const CandidateRow = Schema.Tuple([Schema.String, Schema.Int, Schema.Boolean]);
const CandidateRows = Schema.Array(CandidateRow);
const routingFields = ["id", "from", "to", "json"];
const routeValue = [Schema.Unknown, Schema.Int, Schema.Boolean, Schema.Unknown] as const;
const RoutingRow = Schema.Tuple([Schema.String, Schema.String, ...routeValue]);
const RoutingRows = Schema.Array(RoutingRow);
const ChangedRows = Schema.Array(Schema.Tuple([Schema.String, Schema.Int]));
const typeColumns = [
  Schema.String,
  Schema.Literals([RDF_TYPE, "rdf:type", "@type"]),
  Schema.Literals(["bus:Message", `${BUS}Message`]),
  Schema.Int,
  Schema.Boolean,
  Schema.Literal("@id"),
] as const;
const routingColumns = [
  Schema.String,
  Schema.Literals(routingFields.flatMap((field) => [`bus:${field}`, `${BUS}${field}`])),
  ...routeValue,
] as const;
const typeEvent = [...typeColumns, Schema.Literal(true)] as const;
const routingEvent = [...routingColumns, Schema.Literal(false)] as const;
const HistoryRows = Schema.Array(
  Schema.Union([Schema.Tuple(typeColumns), Schema.Tuple(routingColumns)])
);
const CandidateHistoryRows = Schema.Array(
  Schema.Union([Schema.Tuple(typeEvent), Schema.Tuple(routingEvent)])
);
// Fluree renders unbound UNION variables as null. Check every column,
// including the slots owned by other branches.
const carrierEvent = [
  Schema.String,
  Schema.Null,
  Schema.Null,
  Schema.Int,
  Schema.Null,
  Schema.Null,
  Schema.Null,
  Schema.String,
] as const;
const EvidenceRows = Schema.Array(
  Schema.Union([
    Schema.Tuple([...typeEvent, Schema.Null]),
    Schema.Tuple([...routingEvent, Schema.Null]),
    Schema.Tuple(carrierEvent),
  ])
);
const AdvanceRows = Schema.Array(
  Schema.Union([
    Schema.Tuple([...typeEvent, Schema.Null, Schema.Null]),
    Schema.Tuple([...routingEvent, Schema.Null, Schema.Null]),
    Schema.Tuple([...carrierEvent, Schema.Null]),
    Schema.Tuple([
      Schema.Null,
      Schema.Null,
      Schema.Null,
      Schema.Int,
      Schema.Null,
      Schema.Null,
      Schema.Null,
      Schema.Null,
      Schema.String,
    ]),
  ])
);
const invalidResponse = () => new LedgerError({ message: "Fluree returned an invalid response." });

// Measure the requested suffix after any prefix reuse, before splitting it into requests.
const scanRange = (gap: number) => {
  if (gap === 0) return "0";
  if (gap <= 500) return "1-500";
  if (gap <= 4000) return "501-4000";
  if (gap <= 32_000) return "4001-32000";
  return "32001+";
};
const scanOptions = (from: number, { head }: Pin) =>
  Number.isSafeInteger(from) && Number.isSafeInteger(head) && from >= 0 && from <= head
    ? { attributes: { "mailbox.range": scanRange(head - from) } }
    : undefined;

const decode =
  <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
  (value: unknown) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(Effect.mapError(invalidResponse));

const decodeMessage = (text: string, t: number) =>
  Schema.decodeUnknownEffect(MessageJson)(text).pipe(
    Effect.mapError(
      () => new LedgerError({ message: `A ledger entry at t=${t} could not be decoded.` })
    )
  );

const slice = (
  entries: Array<LocatedSlice["entries"][number]>,
  head: number,
  borrowed = false
): LocatedSlice => {
  entries.sort(
    (a, b) =>
      a.end - b.end || (a.message.id < b.message.id ? -1 : a.message.id > b.message.id ? 1 : 0)
  );
  return {
    entries,
    next: head,
    ...(borrowed ? { borrowedPresence: true as const } : {}),
  };
};

/** One store per admitted ledger. Hints only schedule visits. A complete
 * mailbox decision requires both the carrier and the independent type history. */
export const makeMailboxHistory: MailboxHistoryFactory = ({
  name,
  end,
  guardedHead,
  bounded,
  checkEntryCut,
  history,
  witnessesAt,
  unfiltered,
  recipients,
  carrierOverflow,
  routeOverflow,
}) => {
  const read = Effect.fn("Ledger.read")(function* (from: number) {
    const head = yield* end;
    if (from > head) {
      return yield* new LedgerError({
        message: `Cursor t=${from} is ahead of ${name} (t=${head}): the ledger was restored from an earlier copy, or the cursor was edited. A plain rejoin keeps this cursor; a rejoin with replay restarts it at 0, delivering all the address's past mail again.`,
      });
    }
    const entries = [];
    // Limit the commit range. Multiple entries can still share a transaction.
    for (let start = from + 1; start <= head; start += READ_WINDOW) {
      const stop = Math.min(head, start + READ_WINDOW - 1);
      const rows = yield* history("message_history", start, stop, {
        select: ["?json", "?t"],
        where: assertions("json"),
        orderBy: "?t",
      }).pipe(Effect.flatMap(decode(Rows)));
      for (const [text, t] of rows) {
        const message = yield* decodeMessage(text, t);
        entries.push({ message, end: t });
      }
    }
    return { entries, next: head } satisfies Slice;
  });

  const recentRecipients = Effect.gen(function* () {
    const head = yield* guardedHead;
    if (head <= recipients.through) return recipients.sampled(head, []);
    const start = Math.max(recipients.through + 1, head - RECENT_COMMITS + 1);
    const rows = yield* history("recent_recipients", start, head, {
      select: ["?to", "?t"],
      where: assertions("to"),
      orderBy: [["desc", "?t"]],
      limit: 512,
    }).pipe(Effect.flatMap(decode(Schema.Array(Schema.Tuple([Schema.String, Schema.Int])))));
    return recipients.sampled(
      head,
      rows.filter(([, t]) => t >= start && t <= head)
    );
  });

  const readAt = (from: number, cut: Pin) =>
    bounded(
      Effect.gen(function* () {
        yield* checkEntryCut(from, cut);
        const entries: Array<LocatedSlice["entries"][number]> = [];
        let borrowed = false;
        const carriers = historyWindows(
          cut.head,
          READ_WINDOW,
          unfiltered,
          (start, stop, wide) =>
            mailboxWindow(
              start,
              stop,
              (body) => history("carriers", start, stop, body),
              carrierOverflow,
              wide
                ? undefined
                : (subjects) => {
                    borrowed = true;
                    return witnessesAt(cut, subjects);
                  },
              decodeMessage
            ),
          (row) => row.end,
          carrierOverflow,
          invalidResponse
        );
        for (let start = from + 1; start <= cut.head; start += READ_WINDOW) {
          const window = yield* carriers(start, Math.min(cut.head, start + READ_WINDOW - 1));
          for (const entry of window) entries.push(entry);
        }
        yield* checkEntryCut(from, cut);
        return slice(entries, cut.head, borrowed);
      }),
      "carriers"
    ).pipe(Effect.withSpan("Ledger.readAt", scanOptions(from, cut)));

  const routes = (
    kind: "candidate_routes" | "targeted_routes",
    start: number,
    stop: number,
    subjects?: ReadonlyArray<string>
  ) =>
    history(kind, start, stop, {
      ...routingEvents,
      ...(subjects === undefined
        ? {}
        : { values: [["?m"], subjects.map((subject) => [iri(subject)])] }),
    }).pipe(Effect.flatMap(decode(RoutingRows)));
  const mailboxRouteSubjectsAt = Effect.fn("Ledger.mailboxRouteSubjectsAt")(function* (
    from: number,
    cut: Pin
  ) {
    const changed = yield* history("route_changes", from + 1, cut.head, changedRoutes).pipe(
      Effect.flatMap(decode(ChangedRows)),
      Effect.catchIf(
        (error) => error === routeOverflow,
        () => Effect.succeed(undefined)
      )
    );
    if (changed === undefined) return undefined;
    if (changed.some(([, t]) => t <= from || t > cut.head)) return yield* invalidResponse();
    return [...new Set(changed.map(([subject]) => subject))];
  });
  type Evidence = typeof EvidenceRows.Type | typeof AdvanceRows.Type;
  const partition = (
    rows: typeof CandidateHistoryRows.Type | Evidence,
    start: number,
    stop: number
  ) =>
    Effect.gen(function* () {
      const types: Array<typeof CandidateRow.Type> = [];
      const routing: Array<typeof RoutingRow.Type> = [];
      const carriers: Array<readonly [string, string, number]> = [];
      for (const [subject, predicate, value, t, asserted, datatype, isType, json] of rows) {
        if (subject === null) continue; // Guard row, checked before partitioning.
        if (t < start || t > stop) return yield* invalidResponse();
        if (predicate === null) carriers.push([subject, json, t]);
        else if (isType) types.push([subject, t, asserted]);
        else routing.push([subject, predicate, value, t, asserted, datatype]);
      }
      const typed = yield* scanMailboxCandidates(
        start - 1,
        stop,
        READ_WINDOW,
        () => Effect.succeed(types),
        () => Effect.succeed(routing),
        routeOverflow,
        invalidResponse
      );
      return { typed, carriers };
    });

  type Prefix = ReturnType<typeof candidateHistory>;
  const separateCandidates = (from: number, head: number, prefix?: Prefix) => {
    const types = historyWindows(
      head,
      READ_WINDOW,
      unfiltered,
      (start, stop) =>
        history("candidate_types", start, stop, messageTypes).pipe(
          Effect.flatMap(decode(CandidateRows))
        ),
      (row) => row[1],
      routeOverflow,
      invalidResponse
    );
    const broad = historyWindows(
      head,
      READ_WINDOW,
      unfiltered,
      (start, stop) => routes("candidate_routes", start, stop),
      (row) => row[3],
      routeOverflow,
      invalidResponse
    );
    return scanMailboxCandidates(
      from,
      head,
      READ_WINDOW,
      types,
      (start, stop, subjects) =>
        subjects === undefined
          ? broad(start, stop)
          : routes("targeted_routes", start, stop, subjects),
      routeOverflow,
      invalidResponse,
      prefix
    );
  };

  const mailboxCandidatesAt = (from: number, cut: Pin, prefix?: Prefix) =>
    bounded(
      Effect.gen(function* () {
        yield* checkEntryCut(from, cut);
        const { head } = cut;
        // Only a capacity error permits a retry with separate projections.
        const combined =
          prefix === undefined && head > from && head - from <= READ_WINDOW
            ? yield* history("candidate_events", from + 1, head, candidateEvents).pipe(
                Effect.flatMap(decode(CandidateHistoryRows)),
                Effect.flatMap((rows) => partition(rows, from + 1, head)),
                Effect.catchIf(
                  (error) => error === routeOverflow,
                  () => Effect.succeed(undefined)
                )
              )
            : undefined;
        const candidates = combined?.typed ?? (yield* separateCandidates(from, head, prefix));
        yield* checkEntryCut(from, cut);
        return candidates;
      }),
      "candidates"
    ).pipe(Effect.withSpan("Ledger.mailboxCandidatesAt", scanOptions(from, cut)));

  const evidence = Effect.fnUntraced(function* (rows: Evidence, start: number, head: number) {
    const { typed, carriers } = yield* partition(rows, start, head);
    const entries = yield* decodeCarriers(start, head, decodeMessage)(carriers);
    return { raw: slice(entries, head), typed };
  });
  const separateEvidence = (from: number, cut: Pin, prefix?: Prefix) =>
    Effect.all(
      { raw: readAt(from, cut), typed: mailboxCandidatesAt(from, cut, prefix) },
      { concurrency: 2 }
    );

  const longEvidence = Effect.fnUntraced(function* (from: number, cut: Pin) {
    const entries: Array<LocatedSlice["entries"][number]> = [];
    const scan = candidateHistory();
    const width = HISTORY_BATCH_WINDOWS * READ_WINDOW;
    for (let first = from + 1; first <= cut.head; first += width) {
      const last = Math.min(first + width - 1, cut.head);
      const rows = yield* history("mailbox_evidence", first, last, mailboxHistoryEvents).pipe(
        Effect.flatMap(decode(HistoryRows)),
        Effect.catchIf(
          (error) => error === carrierOverflow,
          () => Effect.succeed(undefined)
        )
      );
      if (rows === undefined) {
        // Continue at the first unread window. Only this read owns the earlier proofs.
        const { raw, typed } = yield* separateEvidence(first - 1, cut, scan);
        return { raw: slice(entries.concat(raw.entries), cut.head, raw.borrowedPresence), typed };
      }
      const windows = Array.from({ length: Math.ceil((last - first + 1) / READ_WINDOW) }, () => ({
        types: new Array<typeof CandidateRow.Type>(),
        routing: new Array<typeof RoutingRow.Type>(),
      }));
      const carriers: Array<readonly [string, string, number]> = [];
      for (const row of rows) {
        const [subject, predicate, value, t, asserted] = row;
        if (asserted && (predicate === "bus:json" || predicate === BUS + "json")) {
          if (typeof value !== "string") return yield* invalidCarrier();
          carriers.push([subject, value, t]);
          continue;
        }
        const window = windows[Math.floor((t - first) / READ_WINDOW)];
        if (!window || t > last) return yield* invalidResponse();
        if (predicate === RDF_TYPE || predicate === "rdf:type" || predicate === "@type")
          window.types.push([subject, t, asserted]);
        else window.routing.push(row);
      }
      // Decode in provider order across the whole response, before sorting for delivery.
      for (const entry of yield* decodeCarriers(first, last, decodeMessage)(carriers))
        entries.push(entry);
      for (const { types, routing } of windows) {
        const window = scan.window(types, true);
        for (const row of routing) window.collect(row);
        window.finish();
      }
    }
    return { raw: slice(entries, cut.head), typed: scan.candidates };
  });

  const mailboxEvidenceAt = (from: number, cut: Pin) => {
    const head = cut.head;
    if (!unfiltered || head <= from) return separateEvidence(from, cut);

    // Only an over-budget response can retry. The fallback shares the
    // original deadline and retains each branch's own cut checks and limits.
    return bounded(
      Effect.gen(function* () {
        yield* checkEntryCut(from, cut);
        const result =
          head - from > READ_WINDOW
            ? yield* longEvidence(from, cut)
            : yield* history("mailbox_evidence", from + 1, head, mailboxEvents).pipe(
                Effect.flatMap(decode(EvidenceRows)),
                Effect.flatMap((rows) => evidence(rows, from + 1, head)),
                Effect.catchIf(
                  (error) => error === carrierOverflow,
                  () => Effect.succeed(undefined)
                )
              );
        if (result === undefined) return yield* separateEvidence(from, cut);
        yield* checkEntryCut(from, cut);
        return result;
      }),
      "evidence"
    ).pipe(Effect.withSpan("Ledger.mailboxEvidenceAt", scanOptions(from, cut)));
  };

  const mailboxAdvanceAt: NonNullable<MailboxHistoryMethods["mailboxAdvanceAt"]> = (
    from,
    priorHead,
    cut,
    accepts
  ) =>
    bounded(
      Effect.gen(function* (): Effect.fn.Return<MailboxAdvance, LedgerError> {
        const { head } = cut;
        if (
          !Number.isSafeInteger(priorHead) ||
          priorHead < from ||
          priorHead >= head ||
          head - priorHead > READ_WINDOW
        )
          return { _tag: "Rebuild" };
        yield* checkEntryCut(from, cut);
        const rows =
          head - from <= READ_WINDOW
            ? yield* history("mailbox_evidence", from + 1, head, advanceEvents(priorHead)).pipe(
                Effect.flatMap(decode(AdvanceRows)),
                Effect.catchIf(
                  (error) => error === carrierOverflow,
                  () => Effect.succeed(undefined)
                )
              )
            : undefined;
        if (rows === undefined) {
          const subjects = yield* mailboxRouteSubjectsAt(priorHead, cut);
          yield* checkEntryCut(from, cut);
          return subjects !== undefined && accepts(subjects)
            ? { _tag: "Reuse" }
            : { _tag: "Rebuild" };
        }

        const changed = new Set<string>();
        for (const row of rows) {
          const t = row[3];
          const subject = row[8];
          if (t <= (subject === null ? from : priorHead) || t > head)
            return yield* invalidResponse();
          if (subject !== null) changed.add(subject);
        }
        // An edit to a closed group requires the original scan. Decoding the
        // suffix first could report damage at the wrong transaction.
        const result = accepts([...changed]) ? yield* evidence(rows, from + 1, head) : undefined;
        yield* checkEntryCut(from, cut);
        return result === undefined ? { _tag: "Rebuild" } : { _tag: "Reuse", evidence: result };
      }),
      "guard"
    ).pipe(Effect.withSpan("Ledger.mailboxAdvanceAt", scanOptions(from, cut)));

  return {
    read,
    readAt,
    recentRecipients,
    mailboxEvidenceAt,
    ...(unfiltered ? { mailboxAdvanceAt } : {}),
  };
};
