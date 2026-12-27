import { carrierBytes } from "@agent-bus/protocol/carrier";
import {
  type Message,
  type MessageReferences,
  messageReferences,
} from "@agent-bus/protocol/messages";

/** Keep these fields stable. They form part of the stored v1 acknowledgment. */
const originalMessage = (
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

/** Inboxes and ordinary history show work references but omit origin. */
export const conversationMessage = (
  message: Parameters<typeof originalMessage>[0] & MessageReferences
) => ({ ...originalMessage(message), ...messageReferences(message) });

/** Durable v1 evidence counts origin and excludes later additions such as work references. */
export const receiptMessageV1 = (message: Message) => ({
  ...originalMessage(message),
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
});

/** Every new admission counts the entire current message, including both origin and references. */
export const publicMessages = (messages: ReadonlyArray<Message>) => ({
  messages: messages.map((message) => ({
    ...receiptMessageV1(message),
    ...messageReferences(message),
  })),
});

/** Exact JSON bytes of a carrier of messages alone: the single-message bound every writer checks. */
export const messageCarrierBytes = (messages: ReadonlyArray<Message>) =>
  carrierBytes(publicMessages(messages));
