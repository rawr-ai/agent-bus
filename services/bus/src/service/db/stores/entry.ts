import { LedgerError } from "@agent-bus/protocol/errors";
import { MessageJson } from "@agent-bus/protocol/messages";
import type { CommandRead, EntryRead, GuardedSource, Ledger, Pin } from "@agent-bus/store/contract";
import { Effect, Option, Schema } from "effect";
import { commandIri, messageIri } from "../../model/policy/entry-identity.ts";

const invalidResponse = () => new LedgerError({ message: "Fluree returned an invalid response." });
const unavailable = () =>
  new LedgerError({
    message: "The entry snapshot is unavailable or the ledger was replaced.",
  });
const Rows = Schema.Array(
  Schema.Tuple([Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))])
);
const iri = (value: string) => ({ "@type": "@id", "@value": value });

// A concrete subject in EXISTS avoids projecting every predicate. Keep the typed
// IRI binding for @t. A partial subject survives as one unbound OPTIONAL row.
const point = (
  subject: string,
  fields: Record<string, unknown>,
  ...links: Record<string, unknown>[]
) => ({
  values: [["?node"], [[iri(subject)]]],
  where: [
    ["exists", { "@id": subject, "?predicate": "?object" }],
    ["optional", { "@id": "?node", ...fields }, ...links],
  ],
});

export const makeEntryStore = ({
  instance,
  incarnation: guardedIncarnation,
  head: guardedHead,
  bounded,
  guardedQuery,
  entryQuery,
  writeCommand,
}: GuardedSource) => {
  const guardedPoint: Ledger["Service"]["guardedPoint"] = (at, read) =>
    bounded(
      Effect.gen(function* () {
        const id = yield* guardedIncarnation;
        if (id !== instance) return yield* unavailable();
        const head = at ?? (yield* guardedHead);
        const result = yield* read({ head, incarnation: id }, (subject, select, fields, ...links) =>
          guardedQuery(head, { select, ...point(subject, fields, ...links) }).pipe(
            Effect.flatMap((rows) =>
              Array.isArray(rows) ? Effect.succeed(rows) : Effect.fail(invalidResponse())
            )
          )
        );
        if ((yield* guardedIncarnation) !== id) return yield* unavailable();
        return result;
      })
    );

  const latestPoint = <A>(read: (cut: Pin) => Effect.Effect<A, LedgerError>) =>
    guardedPoint(undefined, read).pipe(
      Effect.catch(() => Effect.succeed({ status: "UNAVAILABLE" } as const))
    );

  // Only a complete response can establish absence or damage. Transport, JSON
  // and size failures reach latestPoint before we interpret any stored rows.
  const encodingAt = (
    cut: Pin,
    query: typeof guardedQuery,
    subject: string,
    property: "bus:command" | "bus:json"
  ) =>
    Effect.gen(function* () {
      const raw = yield* query(cut.head, {
        select: ["?json", "?t"],
        ...point(subject, {
          ...(property === "bus:command" ? { "@type": "bus:AddressCommand" } : {}),
          [property]: { "@value": "?json", "@t": "?t" },
        }),
      });
      if (!Array.isArray(raw)) return yield* invalidResponse();
      if (raw.length === 0) return { status: "ABSENT", cut } as const;
      const rows = Schema.decodeUnknownOption(Rows)(raw);
      const row = Option.isSome(rows) && rows.value.length === 1 ? rows.value[0] : undefined;
      if (row === undefined) return { status: "MALFORMED", cut } as const;
      const [json, t] = row;
      if (t > cut.head) return yield* invalidResponse();
      return { status: "FOUND", json, t, cut } as const;
    });

  const readCommand = (operation: string): Effect.Effect<CommandRead> =>
    latestPoint((cut) => encodingAt(cut, guardedQuery, commandIri(operation), "bus:command")).pipe(
      Effect.withSpan("Ledger.readCommand")
    );

  const readEntryAt = Effect.fnUntraced(function* (id: string, cut: Pin) {
    const value = yield* encodingAt(cut, entryQuery, messageIri(id), "bus:json");
    if (value.status !== "FOUND") return value;
    const message = Schema.decodeUnknownOption(MessageJson)(value.json);
    if (Option.isNone(message) || message.value.id !== id)
      return { status: "MALFORMED", cut } satisfies EntryRead;
    return { status: "FOUND", message: message.value, t: value.t, cut } satisfies EntryRead;
  });

  const readEntry = (id: string): Effect.Effect<EntryRead> =>
    latestPoint((cut) => readEntryAt(id, cut)).pipe(Effect.withSpan("Ledger.readEntry"));

  // Only a verified change of head can skip the lookup. Timeouts and failed
  // incarnation checks are terminal UNAVAILABLE observations from latestPoint.
  const readEntryIfCurrent = (id: string, expected: Pin) =>
    latestPoint<EntryRead | undefined>((cut) => {
      if (cut.incarnation !== expected.incarnation) return Effect.fail(unavailable());
      return cut.head === expected.head ? readEntryAt(id, cut) : Effect.succeed(undefined);
    });

  /** One update that inserts the command only while its node holds none. */
  const appendCommand = (operation: string, json: string) =>
    writeCommand({
      where: [
        ["optional", { "@id": commandIri(operation), "bus:command": "?existing" }],
        ["filter", "(not (bound ?existing))"],
      ],
      insert: {
        "@id": commandIri(operation),
        "@type": "bus:AddressCommand",
        "bus:command": json,
      },
    }).pipe(Effect.withSpan("Ledger.appendCommand"));

  return { guardedPoint, readEntryIfCurrent, readEntry, readCommand, appendCommand };
};
