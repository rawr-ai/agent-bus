import { MessageReferences } from "@agent-bus/history-contract/work";
import { Schema } from "effect";
import { Association, Runtime } from "./identity";

export { MessageReferences, WorkReference } from "@agent-bus/history-contract/work";

export const messageReferences = ({ issueRef, prRef }: MessageReferences) => ({
  ...(issueRef === undefined ? {} : { issueRef }),
  ...(prRef === undefined ? {} : { prRef }),
});

/** A send needs its supplied fields. An opt-in read needs the complete result contract. */
export const supportsWorkReferences = (
  schema: unknown,
  request: Readonly<Record<string, unknown>> | "result"
) => {
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const fields = object(schema) && schema.properties;
  return (["issueRef", "prRef"] as const).every((key) => {
    const ref = request === "result" ? undefined : request[key];
    if (request !== "result" && ref === undefined) return true;
    const members =
      request === "result"
        ? ["namespace", "id", "url"]
        : object(ref)
          ? Object.keys(ref)
          : undefined;
    const field = object(fields) && fields[key];
    if (
      !members ||
      !object(field) ||
      field.type !== "object" ||
      !Array.isArray(field.required) ||
      !field.required.includes("namespace") ||
      !field.required.includes("id")
    )
      return false;
    const props = field.properties;
    return (
      object(props) &&
      members.every((name) => {
        const member = props[name];
        return object(member) && member.type === "string";
      })
    );
  });
};

/** Where an entry was written from. `repo` and `branch` are optional metadata for queries. */
export class Origin extends Schema.Class<Origin>("Origin")({
  host: Schema.String.annotate({ description: "The machine it was written on." }),
  cwd: Schema.optionalKey(
    Schema.String.annotate({ description: "The writer's working directory." })
  ),
  repo: Schema.optionalKey(
    Schema.String.annotate({ description: "The Git repository at cwd, by its top-level path." })
  ),
  branch: Schema.optionalKey(
    Schema.String.annotate({ description: "The branch checked out there." })
  ),
}) {}

/**
 * A subscriber's announcement. The latest presence per address is that peer's
 * state, and its owner is the session that may use the address: `runtime` and
 * `session`, the runtime's own id for it (a Codex thread id, a Claude Code
 * session id). Presences written before addresses had owners have no session.
 */
export class Presence extends Schema.Class<Presence>("Presence")({
  runtime: Runtime,
  status: Schema.Literals(["joined", "left"]),
  topics: Schema.Array(Schema.String),
  session: Schema.optionalKey(Schema.String),
  /** The installation eligible to wake this join; absent in hostname-routed records. */
  installation: Schema.optionalKey(Schema.String),
  /** The join this one took over from a different session. */
  takeover: Schema.optionalKey(Schema.String),
  /**
   * The first join of the run this one continues: the same session joining
   * again while joined, without replay. Delivery carries its wake state over
   * such a rejoin.
   */
  rejoinOf: Schema.optionalKey(Schema.String),
  codexThreadId: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  /** Absent in legacy presences; the latest presence is never merged with an older one. */
  associations: Schema.optionalKey(Schema.Array(Association)),
}) {}

/**
 * One ledger entry. Recipients in `to` are addresses, `#topic` for topic
 * subscribers, or `*` for every peer.
 */
export class Message extends Schema.Class<Message>("Message")({
  id: Schema.String.annotate({ description: "The message's id, which replies name in replyTo." }),
  ts: Schema.String.annotate({ description: "When it was sent (ISO 8601)." }),
  from: Schema.String.annotate({ description: "The sender's address." }),
  to: Schema.Array(Schema.String).annotate({
    description: "Its recipients: addresses, #topic or *.",
  }),
  kind: Schema.Literals(["message", "presence"]).annotate({
    description: "message, or presence for a join or leave announcement.",
  }),
  subject: Schema.optionalKey(Schema.String.annotate({ description: "Its subject line." })),
  body: Schema.String.annotate({ description: "The message text." }),
  replyTo: Schema.optionalKey(
    Schema.String.annotate({ description: "The id of the message it answers." })
  ),
  ...MessageReferences.fields,
  origin: Schema.optionalKey(Origin),
  presence: Schema.optionalKey(Presence),
  /**
   * The recipients a sender confirmed waking despite inactivity or mutes. Never routes: only
   * members of the audience `to` reaches, other than those it names directly. Earlier releases
   * strip it on decode and deliver normally.
   */
  pierce: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

export const MessageJson = Schema.fromJsonString(Message);

/**
 * What a joined subscriber's latest presence records toward a native wake. `recorded` means the
 * prerequisites this bus routes by are present, not that a wake was checked or will arrive;
 * `interactive` runtimes have no native wake by design. The `no-*` values name what is missing.
 */
export const WakeStanding = Schema.Literals([
  "recorded",
  "interactive",
  "no-installation",
  "no-codex-thread",
  "no-installation-or-codex-thread",
]);
export type WakeStanding = typeof WakeStanding.Type;

/** A direct recipient's standing in one observation: a wake standing, or not joined in it. */
export const RecipientStanding = Schema.Literals([
  "not-joined",
  "no-installation",
  "no-codex-thread",
  "no-installation-or-codex-thread",
]);
export type RecipientStanding = typeof RecipientStanding.Type;
