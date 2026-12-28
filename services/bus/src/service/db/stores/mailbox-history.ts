import { LedgerError } from "@agent-bus/protocol/errors";
import { MessageJson } from "@agent-bus/protocol/messages";
import type {
  LocatedSlice,
  MailboxHistoryMethods,
  MailboxHistorySource,
  Pin,
  Slice,
} from "@agent-bus/store/contract";
import { Effect, Schema } from "effect";
import { MAILBOX_WINDOW as READ_WINDOW } from "../../model/policy/mailbox-read";
import type { makeActivityStore } from "./activity";
import { historyWindows } from "./history-windows";
import { scanMailboxCandidates } from "./mailbox-candidate-scan";
import {
  assertions,
  candidateEvents,
  changedRoutes,
  messageTypes,
  routingEvents,
} from "./mailbox-projections";
import { mailboxWindow } from "./mailbox-window";

type MailboxHistoryFactory = (
  source: MailboxHistorySource & Pick<ReturnType<typeof makeActivityStore>, "witnessesAt">
) => MailboxHistoryMethods;

const BUS = "https://rawr.ai/ns/agent-bus#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const iri = (value: string) => ({ "@type": "@id", "@value": value });
const Rows = Schema.Array(
  Schema.Tuple([Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))])
);
const CandidateRow = Schema.Tuple([Schema.String, Schema.Int, Schema.Boolean]);
const CandidateRows = Schema.Array(CandidateRow);
const routingFields = ["id", "from", "to"];
const routeValue = [Schema.Unknown, Schema.Int, Schema.Boolean, Schema.Unknown] as const;
const RoutingRow = Schema.Tuple([Schema.String, Schema.String, ...routeValue]);
const RoutingRows = Schema.Array(RoutingRow);
const ChangedRows = Schema.Array(Schema.Tuple([Schema.String, Schema.Int]));
const CandidateHistoryRows = Schema.Array(
  Schema.Union([
    Schema.Tuple([
      Schema.String,
      Schema.Literals([RDF_TYPE, "rdf:type", "@type"]),
      Schema.Literals(["bus:Message", `${BUS}Message`]),
      Schema.Int,
      Schema.Boolean,
      Schema.Literal("@id"),
      Schema.Literal(true),
    ]),
    Schema.Tuple([
      Schema.String,
      Schema.Literals(routingFields.flatMap((field) => [`bus:${field}`, `${BUS}${field}`])),
      ...routeValue,
      Schema.Literal(false),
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

  // The single Codex sweep can skip old hints. Losing this watermark only repeats a check.
  let hintedThrough = 0;
  const recentRecipients = Effect.gen(function* () {
    const head = yield* guardedHead;
    if (head <= hintedThrough) {
      hintedThrough = head;
      return [];
    }
    const start = Math.max(hintedThrough + 1, head - 63);
    const rows = yield* history("recent_recipients", start, head, {
      select: ["?to", "?t"],
      where: assertions("to"),
      orderBy: [["desc", "?t"]],
      limit: 512,
    }).pipe(Effect.flatMap(decode(Schema.Array(Schema.Tuple([Schema.String, Schema.Int])))));
    hintedThrough = head;
    return rows.filter(([, t]) => t >= start && t <= head).map(([to]) => to);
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
        entries.sort(
          (a, b) =>
            a.end - b.end ||
            (a.message.id < b.message.id ? -1 : a.message.id > b.message.id ? 1 : 0)
        );
        return {
          entries,
          next: cut.head,
          ...(borrowed ? { borrowedPresence: true as const } : {}),
        } satisfies LocatedSlice;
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
  const mailboxRouteSubjectsAt = (from: number, cut: Pin) =>
    bounded(
      Effect.gen(function* () {
        if (cut.head <= from || cut.head - from > READ_WINDOW) return undefined;
        yield* checkEntryCut(from, cut);
        const changed = yield* history("route_changes", from + 1, cut.head, changedRoutes).pipe(
          Effect.flatMap(decode(ChangedRows)),
          Effect.catchIf(
            (error) => error === routeOverflow,
            () => Effect.succeed(undefined)
          )
        );
        if (changed === undefined) return undefined;
        if (changed.some(([, t]) => t <= from || t > cut.head)) return yield* invalidResponse();
        yield* checkEntryCut(from, cut);
        return [...new Set(changed.map(([subject]) => subject))];
      }),
      "guard"
    ).pipe(Effect.withSpan("Ledger.mailboxRouteSubjectsAt"));
  // In one window the two branches have identical time and visibility bounds.
  const combinedWindow = (start: number, stop: number) =>
    Effect.gen(function* () {
      const rows = yield* history("candidate_events", start, stop, candidateEvents).pipe(
        Effect.flatMap(decode(CandidateHistoryRows))
      );
      const typed: Array<typeof CandidateRow.Type> = [];
      const routing: Array<typeof RoutingRow.Type> = [];
      for (const [subject, predicate, value, t, asserted, datatype, isType] of rows) {
        if (t < start || t > stop) return yield* invalidResponse();
        if (isType === true) typed.push([subject, t, asserted]);
        else routing.push([subject, predicate, value, t, asserted, datatype]);
      }
      return { typed, routing };
    });
  const mailboxCandidatesAt = (from: number, cut: Pin) =>
    bounded(
      Effect.gen(function* () {
        yield* checkEntryCut(from, cut);
        const { head } = cut;
        // Only a capacity error permits a retry with separate projections.
        const combined =
          head > from && head - from <= READ_WINDOW
            ? yield* combinedWindow(from + 1, head).pipe(
                Effect.catchIf(
                  (error) => error === routeOverflow,
                  () => Effect.succeed(undefined)
                )
              )
            : undefined;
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
        const candidates = yield* scanMailboxCandidates(
          from,
          head,
          READ_WINDOW,
          combined ? () => Effect.succeed(combined.typed) : types,
          combined
            ? () => Effect.succeed(combined.routing)
            : (start, stop, subjects) =>
                subjects === undefined
                  ? broad(start, stop)
                  : routes("targeted_routes", start, stop, subjects),
          routeOverflow,
          invalidResponse
        );
        yield* checkEntryCut(from, cut);
        return candidates;
      }),
      "candidates"
    ).pipe(Effect.withSpan("Ledger.mailboxCandidatesAt", scanOptions(from, cut)));

  return {
    read,
    readAt,
    recentRecipients,
    mailboxCandidatesAt,
    ...(unfiltered ? { mailboxRouteSubjectsAt } : {}),
  };
};
