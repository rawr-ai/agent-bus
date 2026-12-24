import type { Message } from "@agent-bus/protocol/messages";

/** The complete message as shown in inboxes and ordinary history. */
export const conversationMessage = (
  message: Pick<Message, "id" | "ts" | "from" | "to" | "kind" | "body" | "subject" | "replyTo">
) => ({
  id: message.id,
  ts: message.ts,
  from: message.from,
  to: message.to,
  kind: message.kind,
  body: message.body,
  ...(message.subject === undefined ? {} : { subject: message.subject }),
  ...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
});

/** Historical public projection used by write admission and persisted v1 acknowledgement evidence. */
export const publicMessages = (messages: ReadonlyArray<Message>) => ({
  messages: messages.map((message) => ({
    ...conversationMessage(message),
    ...(message.origin === undefined
      ? {}
      : {
          origin: {
            host: message.origin.host,
            ...(message.origin.cwd === undefined ? {} : { cwd: message.origin.cwd }),
            ...(message.origin.repo === undefined ? {} : { repo: message.origin.repo }),
            ...(message.origin.branch === undefined ? {} : { branch: message.origin.branch }),
          },
        }),
  })),
});

/**
 * Exact JSON bytes of a duplicated public MCP result, excluding the JSON-RPC envelope: the
 * structured content once as itself and once as escaped text, both counted. Key order does not
 * change the count.
 */
export const carrierBytes = (structuredContent: object) =>
  Buffer.byteLength(
    JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
      isError: false,
    }),
    "utf8"
  );

/** Exact JSON bytes of a carrier of messages alone: the single-message bound every writer checks. */
export const messageCarrierBytes = (messages: ReadonlyArray<Message>) =>
  carrierBytes(publicMessages(messages));
