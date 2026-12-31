import { LedgerError } from "@agent-bus/protocol/errors";
import type { Message } from "@agent-bus/protocol/messages";
import type { GuardedSource, Pin } from "@agent-bus/store/contract";
import {
  columns,
  invalidFence as invalid,
  literal,
  metadata,
  ownershipEra,
  pattern,
  readTerm,
  unavailableFence,
} from "@agent-bus/store/format";
import { Effect, Schema } from "effect";
import { messageIri } from "../../model/policy/entry-identity.ts";
import { mailboxIri } from "../../model/policy/mailbox-record";
import { decodeDispatch, dispatchField, dispatchIri, readDispatch } from "./dispatch";

export interface Transition {
  readonly message: Message;
  readonly id: string;
  readonly previous: string | null;
  readonly t: number;
}

type Query = Readonly<Record<string, unknown>>;
type IO<A> = Effect.Effect<A, LedgerError>;
const string = (value: string) => ({ "@value": value, "@type": "xsd:string" });
const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const slotPrefix = (address: string) =>
  `urn:agent-bus:presence-slot:${hash(JSON.stringify(address))}:`;
const slot = (address: string, prior: string | null) =>
  slotPrefix(address) + hash(JSON.stringify(prior));
export const vacantSuccessor = (subject: string) => [
  ownershipEra,
  ["optional", { "@id": subject, "?slotPredicate": "?slotObject" }],
  ["filter", "(not (bound ?slotObject))"],
];
export const successor = (subject: string, operation: string) => ({
  "@id": subject,
  "bus:presenceSuccessor": string(hash(JSON.stringify(operation))),
});
export const predecessor = (subject: string) => ({ "bus:presencePredecessor": string(subject) });
export interface Ownership {
  readonly prepare: (address: string, basis: Pin) => IO<string>;
  readonly proves: (
    address: string,
    id: string,
    t: number,
    cut: Pin,
    expected?: string
  ) => IO<boolean>;
}
const EdgeRows = Schema.Array(Schema.Tuple([Schema.Int, ...literal]));
const branch = (subject: string, property: string, part: number) => [
  pattern(subject, property),
  // Ask the indexed scan for the assertion time before UNION. Pass missing times
  // through to the decoder so a competing value cannot disappear from the proof.
  ["filter", "(>= (coalesce (t ?value) 0) 0)"],
  ["bind", "?part", String(part)],
  ...metadata,
];

export const makeOwnership = (
  at: (head: number, query: Query) => IO<unknown>,
  eraAt: GuardedSource["eraAt"],
  transition: (address: string, basis: Pin) => IO<Transition | undefined>
) => {
  const term = readTerm(at);
  // Preparation knows both subjects from the validated transition. Read them in
  // one snapshot. For a change of owner include the dispatch fact as a third arm.
  const checkEdge = (address: string, last: Transition, cut: Pin, presence: boolean) =>
    Effect.gen(function* () {
      const previous = slot(address, last.previous);
      const response = yield* at(cut.head, {
        select: ["?part", ...columns],
        where: [
          [
            "union",
            branch(messageIri(last.id), "bus:presencePredecessor", 1),
            branch(previous, "bus:presenceSuccessor", 2),
            ...(presence ? [branch(dispatchIri(mailboxIri(address)), dispatchField, 3)] : []),
          ],
        ],
        limit: presence ? 4 : 3,
      }).pipe(Effect.mapError(unavailableFence));
      const rows = yield* Schema.decodeUnknownEffect(EdgeRows)(response).pipe(
        Effect.mapError(invalid)
      );
      const link = rows.find(([part]) => part === 1);
      const edge = rows.find(([part]) => part === 2);
      if (
        rows.filter(([part]) => part !== 3).length !== 2 ||
        last.t > cut.head ||
        link?.[1] !== previous ||
        link[2] !== last.t ||
        edge?.[1] !== hash(JSON.stringify(last.id)) ||
        edge[2] !== last.t
      )
        return yield* invalid();
      return yield* decodeDispatch(
        mailboxIri(address),
        cut,
        rows.filter(([part]) => part === 3).map(([, value, t]) => [value, t] as const)
      );
    });
  // Confirmation may have to discover the successor subject from the stored link.
  const matchesEdge: Ownership["proves"] = (address, id, t, cut, expected) =>
    Effect.gen(function* () {
      const link = yield* term(messageIri(id), "bus:presencePredecessor", cut);
      if (
        link.t !== t ||
        !link.value.startsWith(slotPrefix(address)) ||
        !/^[0-9a-f]{64}$/.test(link.value.slice(slotPrefix(address).length)) ||
        (expected !== undefined && link.value !== expected)
      )
        return false;
      const edge = yield* term(link.value, "bus:presenceSuccessor", cut);
      return edge.value === hash(JSON.stringify(id)) && edge.t === t;
    });
  const prepare = (address: string, basis: Pin, presence: boolean) =>
    Effect.gen(function* () {
      const era = yield* eraAt(basis);
      const last = yield* transition(address, basis);
      if (last?.t === era) return yield* invalid();
      const dispatch =
        last && last.t > era
          ? yield* checkEdge(address, last, basis, presence)
          : presence
            ? yield* readDispatch(at, address, basis)
            : null;
      return { slot: slot(address, last?.id ?? null), dispatch };
    });
  const ownership: Ownership = {
    proves: (address, id, t, cut, expected) =>
      Effect.gen(function* () {
        if (t <= (yield* eraAt(cut))) return false;
        return yield* matchesEdge(address, id, t, cut, expected);
      }),
    prepare: (address, basis) =>
      Effect.map(prepare(address, basis, false), (result) => result.slot),
  };
  return {
    ...ownership,
    preparePresence: (address: string, basis: Pin) => prepare(address, basis, true),
  };
};
