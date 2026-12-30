import { topicName } from "@agent-bus/protocol/identity";
import type { Message, Presence, WakeStanding } from "@agent-bus/protocol/messages";

export const MAX_ASSOCIATION_BYTES = 16_384;
export const MAX_ASSOCIATED_ADDRESS_BYTES = 512;

export interface Subscriber {
  readonly address: string;
  readonly presence: Presence;
  /** Id of the presence entry that made this the peer's current state. */
  readonly joinId: string;
  /** When that presence was written. */
  readonly since?: string | undefined;
  /** The machine the peer joined from; only that machine's bus delivers to it. */
  readonly host?: string | undefined;
  /** The peer's working directory, which locates the messages it sends. */
  readonly cwd?: string | undefined;
}

/** Whether a `#topic` recipient names one of the subscriber's topics. */
const subscribes = (subscriber: Subscriber, recipient: string) =>
  recipient.startsWith("#") &&
  subscriber.presence.topics.some(
    // Keep literal legacy matching, and accept its valid #prefixed subscriptions too.
    (topic) => topic === recipient.slice(1) || topicName(topic) === recipient.slice(1)
  );

/** A route that can reach this subscriber, independent of wake standing and mutes. */
export const matchesRecipient = (subscriber: Subscriber, recipient: string): boolean =>
  recipient === "*" || recipient === subscriber.address || subscribes(subscriber, recipient);

/** Whether a message should be delivered to a subscriber. Senders never receive their own. */
export const isFor = (message: Message, subscriber: Subscriber): boolean =>
  message.kind === "message" &&
  message.from !== subscriber.address &&
  message.to.some((recipient) => matchesRecipient(subscriber, recipient));

/** The ambient routes by which a message reaches a subscriber: `*` and its matching #topics. */
export const ambientRoutes = (
  message: Pick<Message, "to">,
  subscriber: Subscriber
): Array<string> =>
  message.to.filter((recipient) => recipient === "*" || subscribes(subscriber, recipient));

/**
 * Each address's latest presence, joined or left, folded from presence
 * entries oldest first. Joins and leaves from before addresses had owners
 * (no session) are ignored. Delivery folds the presences at head; the query
 * catalogue folds the ones visible at its snapshot, with the same rule.
 */
export const latestPresences = (entries: Iterable<Message>): Map<string, Subscriber> => {
  const latest = new Map<string, Subscriber>();
  for (const message of entries) {
    if (message.presence?.session === undefined) continue;
    latest.set(message.from, {
      address: message.from,
      presence: message.presence,
      joinId: message.id,
      since: message.ts,
      host: message.origin?.host,
      cwd: message.origin?.cwd,
    });
  }
  return latest;
};

/** The recorded wake prerequisites of a joined presence, from its runtime alone. */
export const wakeStanding = (presence: Presence): WakeStanding => {
  const installation = presence.installation !== undefined;
  switch (presence.runtime) {
    case "human":
    case "other":
      return "interactive";
    case "claude":
      return installation ? "recorded" : "no-installation";
    case "codex": {
      const thread = presence.codexThreadId !== undefined;
      if (installation && thread) return "recorded";
      if (installation) return "no-codex-thread";
      return thread ? "no-installation" : "no-installation-or-codex-thread";
    }
  }
};

/** The run a join belongs to: the first join of a run of ordinary rejoins by one session. */
export const runOf = (subscriber: Subscriber) => subscriber.presence.rejoinOf ?? subscriber.joinId;
