import type { RecipientStanding } from "@agent-bus/protocol/messages";
import { type Subscriber, wakeStanding } from "../../../../model/policy/subscriptions";

/**
 * The direct recipients of a send whose wake prerequisites one presence observation shows
 * lacking, in first-named order. Topics, `*` and the sender itself are not direct recipients;
 * an address with no session-bearing presence, or whose latest one is a leave, is not joined in
 * that observation. An empty result says nothing lacking was observed, never that a wake routes.
 */
export const lackingWake = (
  latest: ReadonlyMap<string, Subscriber>,
  from: string,
  to: ReadonlyArray<string>
): Array<{ readonly address: string; readonly standing: RecipientStanding }> => {
  const lacking: Array<{ address: string; standing: RecipientStanding }> = [];
  const seen = new Set<string>();
  for (const address of to) {
    if (address === "*" || address.startsWith("#") || address === from || seen.has(address)) {
      continue;
    }
    seen.add(address);
    const subscriber = latest.get(address);
    if (subscriber === undefined || subscriber.presence.status !== "joined") {
      lacking.push({ address, standing: "not-joined" });
      continue;
    }
    const standing = wakeStanding(subscriber.presence);
    if (standing !== "recorded" && standing !== "interactive") lacking.push({ address, standing });
  }
  return lacking;
};
