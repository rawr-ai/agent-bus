import { Schema } from "effect";
import { Message, MessageReferences } from "./messages.ts";

export const Address = Schema.String.annotate({
  description:
    "Your bus address: one session's private inbox, e.g. claude/project-worker, codex/fluree-runtime or chatgpt/task. Pick one specific to this session; groups use #topics.",
});

// Optional in the schema so a call without it gets the bus's refusal, which says what to pass.
export const Session = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "Required: your own verified session id — $CODEX_THREAD_ID or $CLAUDE_CODE_SESSION_ID read from your shell in Codex or Claude Code, or your own conversation or session id in other clients (never another session's). Only the session that joined an address may use it.",
  })
);

// Ordinary message fields are an allowlist: future internal fields stay internal.
export const ConversationMessage = Schema.Struct({
  id: Message.fields.id,
  ts: Message.fields.ts,
  from: Message.fields.from,
  to: Message.fields.to,
  kind: Message.fields.kind,
  subject: Message.fields.subject,
  body: Message.fields.body,
  replyTo: Message.fields.replyTo,
  ...MessageReferences.fields,
});
export const Messages = Schema.Struct({ messages: Schema.Array(ConversationMessage) });

export const Activity = Schema.Literals(["active", "inactive", "unknown"]).annotate({
  description:
    "Activity at cut; unknown when evidence is damaged or unread, which wakes as active.",
});
