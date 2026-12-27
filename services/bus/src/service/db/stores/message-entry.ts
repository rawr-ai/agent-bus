import { LedgerError } from "@agent-bus/protocol/errors";
import { type Message, MessageJson } from "@agent-bus/protocol/messages";
import { Effect, Schema } from "effect";
import { storable } from "../../model/policy/entry-admission";
import { messageIri, workKeys } from "../../model/policy/entry-identity.ts";

export const entryContext = {
  bus: "https://rawr.ai/ns/agent-bus#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
};
const encode = Schema.encodeEffect(MessageJson);
export const encodeStorable = (entry: Message) =>
  Effect.gen(function* () {
    yield* storable(entry);
    return yield* encode(entry).pipe(
      Effect.mapError(() => new LedgerError({ message: "The ledger entry could not be encoded." }))
    );
  });
const optional = <K extends string, V>(key: K, value: V | undefined) =>
  value === undefined ? {} : { [key]: value };

/**
 * The graph projection of a message. `bus:json` keeps the exact encoded
 * message, which is what the bus reads back; the other predicates exist so the
 * ledger can be queried, searched and joined (replies link to the message they
 * answer).
 */
export const toNode = (message: Message, json: string) => ({
  "@context": entryContext,
  "@id": messageIri(message.id),
  "@type": message.kind === "presence" ? "bus:Presence" : "bus:Message",
  "bus:id": message.id,
  "bus:ts": { "@value": message.ts, "@type": "xsd:dateTime" },
  "bus:from": message.from,
  "bus:to": [...message.to],
  "bus:body": message.body,
  "bus:json": json,
  ...(message.issueRef || message.prRef ? { "bus:workKey": workKeys(message) } : {}),
  ...optional("bus:subject", message.subject),
  ...optional(
    "bus:replyTo",
    message.replyTo === undefined ? undefined : { "@id": messageIri(message.replyTo) }
  ),
  ...optional("bus:host", message.origin?.host),
  ...optional("bus:cwd", message.origin?.cwd),
  ...optional("bus:repo", message.origin?.repo),
  ...optional("bus:branch", message.origin?.branch),
  ...optional("bus:runtime", message.presence?.runtime),
  ...optional("bus:status", message.presence?.status),
});

const stringAsLiteral = (value: unknown) =>
  typeof value === "string" ? { "@value": value, "@type": "xsd:string" } : value;

/** Conditional INSERT templates treat bare object strings beginning with '?' as variables. */
export const toGuardedNode = (message: Message, json: string) => {
  const { "@context": _, "@id": id, "@type": type, ...properties } = toNode(message, json);
  return {
    "@id": id,
    "@type": type,
    ...Object.fromEntries(
      Object.entries(properties).map(([property, value]) => [
        property,
        Array.isArray(value) ? value.map(stringAsLiteral) : stringAsLiteral(value),
      ])
    ),
  };
};
