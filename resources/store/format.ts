import { LedgerError } from "@agent-bus/protocol/errors";
import { Effect, Schema } from "effect";
import type { GuardedSource, Pin } from "./contract.ts";

/** These terms must agree at genesis, binding verification and every guarded write. */
export const entryContext = {
  bus: "https://rawr.ai/ns/agent-bus#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
};
// A failed request says nothing about the evidence at the requested cut.
export const unavailableFence = () =>
  new LedgerError({ message: "The ledger ownership fence check is unavailable." });
export const invalidFence = () =>
  new LedgerError({
    message:
      "The ledger ownership fence is missing or inconsistent; no new write can be authorized.",
  });
export const eraSubject = "urn:agent-bus:ownership-era";
const string = (value: string) => ({ "@value": value, "@type": "xsd:string" });
export const ownershipEra = { "@id": eraSubject, "bus:presenceEra": string("successor-1") };
export const literal = [
  Schema.String,
  Schema.Int,
  Schema.Literal(true),
  Schema.Literals(["xsd:string", "http://www.w3.org/2001/XMLSchema#string"]),
] as const;
export const Rows = Schema.Array(Schema.Tuple(literal));
export const columns = ["?value", "?t", "?literal", "?datatype"];
export const pattern = (subject: string, property: string) => ({
  "@id": subject,
  [property]: { "@value": "?value", "@t": "?t" },
});
export const metadata = [
  ["bind", "?literal", "(isLiteral ?value)"],
  ["bind", "?datatype", "(datatype ?value)"],
];

export const readTerm =
  (at: GuardedSource["at"]) => (subject: string, property: string, cut: Pin) =>
    Effect.gen(function* () {
      const response = yield* at(cut.head, {
        select: columns,
        where: [pattern(subject, property), ...metadata],
        limit: 2,
      }).pipe(Effect.mapError(unavailableFence));
      const rows = yield* Schema.decodeUnknownEffect(Rows)(response).pipe(
        Effect.mapError(invalidFence)
      );
      const row = rows[0];
      if (rows.length !== 1 || !row || row[1] < 1 || row[1] > cut.head)
        return yield* invalidFence();
      return { value: row[0], t: row[1] };
    });
