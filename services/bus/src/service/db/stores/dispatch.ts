import { LedgerError } from "@agent-bus/protocol/errors";
import { MessageJson } from "@agent-bus/protocol/messages";
import { DispatchKey, sameDispatchKey } from "@agent-bus/protocol/wake";
import type { DispatchState, GuardedSource, Pin } from "@agent-bus/store/contract";
import { columns, literal, metadata, pattern } from "@agent-bus/store/format";
import { Effect, Option, Schema } from "effect";
import { messageIri } from "../../model/policy/entry-identity";
import { mailboxIri } from "../../model/policy/mailbox-record";
import type { Transition } from "./ownership";

const identity = Schema.String.check(Schema.isMinLength(1));
const Fact = Schema.Union([
  Schema.Struct({ status: Schema.Literal("CLOSED"), revision: identity }),
  Schema.Struct({ status: Schema.Literal("OPEN"), key: DispatchKey, attempt: identity }),
]);
type Fact = typeof Fact.Type;
const json = Schema.fromJsonString(Fact);
const encode = Schema.encodeSync(json);
const decode = Schema.decodeUnknownOption(json, { onExcessProperty: "error" });
const invalid = () => new LedgerError({ message: "Invalid or unavailable dispatch guard." });
export const dispatchIri = (mailbox: string) => mailbox + ":dispatch";
export const dispatchField = "bus:dispatchGuard";
const subject = (address: string) => dispatchIri(mailboxIri(address));
const string = (value: string) => ({ "@value": value, "@type": "xsd:string" });
const node = (address: string, fact: Fact) => ({
  "@id": subject(address),
  [dispatchField]: string(encode(fact)),
});

export const decodeDispatch = (
  mailbox: string,
  cut: Pin,
  rows: readonly (readonly [string, number])[]
) =>
  Effect.gen(function* () {
    const row = rows[0];
    if (!row) return null;
    const fact = decode(row[0]);
    if (
      rows.length !== 1 ||
      row[1] < 1 ||
      row[1] > cut.head ||
      Option.isNone(fact) ||
      encode(fact.value) !== row[0]
    )
      return yield* invalid();
    if (fact.value.status === "OPEN") {
      const { binding } = fact.value.key;
      if (
        mailboxIri(binding.address) !== mailbox ||
        binding.incarnation !== cut.incarnation ||
        binding.runtime !== "codex"
      )
        return yield* invalid();
    }
    return fact.value;
  });

export const readDispatch = (at: GuardedSource["at"], address: string, cut: Pin) =>
  Effect.gen(function* () {
    if (cut.head === 0) return null;
    const response = yield* at(cut.head, {
      select: columns,
      where: [pattern(subject(address), dispatchField), ...metadata],
      limit: 2,
    });
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.Tuple(literal)))(
      response
    ).pipe(Effect.mapError(invalid));
    return yield* decodeDispatch(
      mailboxIri(address),
      cut,
      rows.map(([v, t]) => [v, t] as const)
    );
  });

/** Every writer compares the exact prior value, including first absence. A closed
 * revision never recurs, even when the mailbox and ownership have not moved. */
export const dispatchWhere = (address: string, prior: Fact | null) => {
  const id = subject(address);
  return prior === null
    ? [
        ["optional", { "@id": id, "?dispatchPredicate": "?dispatchObject" }],
        ["filter", "(not (bound ?dispatchObject))"],
      ]
    : [
        ["values", ["?expectedGuard", [string(encode(prior))]]],
        { "@id": id, [dispatchField]: "?actualGuard" },
        ["filter", "(sameTerm ?actualGuard ?expectedGuard)"],
        [
          "optional",
          { "@id": id, [dispatchField]: "?otherGuard" },
          ["filter", "(not (sameTerm ?otherGuard ?expectedGuard))"],
        ],
        ["filter", "(not (bound ?otherGuard))"],
      ];
};

type Conditions = (
  address: string,
  cut: Pin,
  prior: string | null
) => Effect.Effect<readonly unknown[] | undefined, LedgerError>;

export const makeDispatch = (
  source: GuardedSource & {
    readonly transition: (
      address: string,
      cut: Pin
    ) => Effect.Effect<Transition | undefined, LedgerError>;
  },
  conditions: Conditions
) => {
  const checked = (address: string, cut: Pin) =>
    Effect.gen(function* () {
      if (
        cut.incarnation !== source.instance ||
        !Number.isSafeInteger(cut.head) ||
        cut.head < 0 ||
        (yield* source.incarnation) !== cut.incarnation ||
        (yield* source.head) < cut.head
      )
        return yield* invalid();
      const fact = yield* readDispatch(source.at, address, cut);
      if ((yield* source.incarnation) !== cut.incarnation) return yield* invalid();
      return fact;
    });
  const dispatchAt = (address: string, cut: Pin) =>
    source.bounded(
      Effect.gen(function* (): Effect.fn.Return<DispatchState, LedgerError> {
        const fact = yield* checked(address, cut);
        return fact?.status === "OPEN"
          ? { status: "OPEN", key: fact.key }
          : { status: "CLOSED", revision: fact?.revision ?? null };
      })
    );

  // A no-op can answer with the winning commit. A unique attempt distinguishes two
  // requests presenting the same key. Never promote an uncertain response to a grant.
  const replace = (
    address: string,
    cut: Pin,
    prior: Fact | null,
    next: Fact,
    where: readonly unknown[]
  ) =>
    Effect.gen(function* () {
      const head = yield* source.update({
        where: [...where, ...dispatchWhere(address, prior)],
        ...(prior === null ? {} : { delete: node(address, prior) }),
        insert: node(address, next),
      });
      if (head < cut.head) return "UNKNOWN" as const;
      const actual = yield* checked(address, { head, incarnation: cut.incarnation });
      if (actual && encode(actual) === encode(next) && head > cut.head) return "APPLIED" as const;
      return "REFUSED" as const;
    });

  const keyOf = Schema.decodeUnknownOption(DispatchKey, { onExcessProperty: "error" });
  const holdingConditions = (key: DispatchKey, basis: Pin, last: Transition) =>
    Effect.gen(function* () {
      const { address, session, installation, run } = key.binding;

      const p = last.message.presence;
      if (
        last.id !== key.joinId ||
        p?.status !== "joined" ||
        p.runtime !== "codex" ||
        p.session !== session ||
        p.codexThreadId !== session ||
        p.installation !== installation ||
        (p.rejoinOf ?? last.id) !== run
      )
        return undefined;
      const where = yield* conditions(address, basis, key.prior);
      if (!where) return undefined;
      const holding = {
        "@id": messageIri(last.id),
        "bus:json": string(
          yield* Schema.encodeEffect(MessageJson)(last.message).pipe(Effect.mapError(invalid))
        ),
      };
      return [...where, holding];
    });
  const openDispatch = (key: DispatchKey, basis: Pin) =>
    source
      .bounded(
        Effect.gen(function* () {
          if (
            Option.isNone(keyOf(key)) ||
            key.binding.runtime !== "codex" ||
            key.binding.incarnation !== basis.incarnation ||
            basis.incarnation !== source.instance
          )
            return "REFUSED" as const;
          const { address } = key.binding;
          const last = yield* source.transition(address, basis);
          if (!last) return "REFUSED" as const;
          const where = yield* holdingConditions(key, basis, last);
          if (!where) return "REFUSED" as const;
          const prior: Fact | null =
            key.prior === null ? null : { status: "CLOSED", revision: key.prior };
          const result = yield* replace(
            address,
            basis,
            prior,
            { status: "OPEN", key, attempt: Bun.randomUUIDv7() },
            where
          );
          return result === "APPLIED" ? ("OPENED" as const) : result;
        })
      )
      .pipe(Effect.catch(() => Effect.succeed("UNKNOWN" as const)));

  const closeDispatch = (key: DispatchKey) =>
    source
      .bounded(
        Effect.gen(function* () {
          if (
            Option.isNone(keyOf(key)) ||
            key.binding.runtime !== "codex" ||
            key.binding.incarnation !== source.instance
          )
            return "REFUSED" as const;
          const { address, incarnation } = key.binding;
          const cut = { head: yield* source.head, incarnation };
          const prior = yield* checked(address, cut);
          let where: readonly unknown[] = [];
          if (prior?.status === "OPEN") {
            if (!sameDispatchKey(prior.key, key)) return "REFUSED" as const;
          } else if ((prior?.revision ?? null) !== key.prior) {
            // A newer closed revision already excludes this request. Missing evidence
            // for a previously recorded revision cannot prove retirement.
            return prior === null ? ("REFUSED" as const) : ("CLOSED" as const);
          } else {
            // Withdrawal may arrive before the open. A successor already fences
            // that join. Otherwise prove the same holding before consuming its
            // predecessor, including first absence, on behalf of this installation.
            const last = yield* source.transition(address, cut);
            if (!last) return "REFUSED" as const;
            if (last.id !== key.joinId) return "CLOSED" as const;
            const current = yield* holdingConditions(key, cut, last);
            if (!current) return "REFUSED" as const;
            where = current;
          }
          const result = yield* replace(
            address,
            cut,
            prior,
            { status: "CLOSED", revision: Bun.randomUUIDv7() },
            where
          );
          return result === "APPLIED" ? ("CLOSED" as const) : ("UNKNOWN" as const);
        })
      )
      .pipe(Effect.catch(() => Effect.succeed("UNKNOWN" as const)));
  return { dispatchAt, openDispatch, closeDispatch };
};
