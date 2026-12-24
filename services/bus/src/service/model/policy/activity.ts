import {
  type ActivityReason,
  type ActivityValue,
  AddressCommand,
  type MuteScope,
} from "@agent-bus/protocol/activity";
import type { Message } from "@agent-bus/protocol/messages";
import type { DirectScan, Logged } from "@agent-bus/store/contract";
import { Schema } from "effect";
import { runOf, type Subscriber } from "./subscriptions";

export const AddressCommandJson = Schema.fromJsonString(AddressCommand);

export type Verdict =
  | { readonly status: "APPLIED" }
  | { readonly status: "CONFLICT"; readonly reason: "not-joined" | "not-holder" | "stale-run" };

/** Where activity was last set: by a reset (active) or an accepted command. */
export interface Anchor {
  readonly value: typeof ActivityValue.Type;
  readonly t: number;
  /** When it was set, or "" when nothing recorded that. */
  readonly ts: string;
}

/** An address's state folded from its presences and commands in commit order. */
export interface Standing {
  /** The latest session-bearing presence, joined or left, as latestPresences reads it. */
  readonly holder: Subscriber | undefined;
  readonly anchor: Anchor;
  readonly mutes: ReadonlyArray<MuteScope>;
  /** Each command's verdict at its own commit, by operation. */
  readonly verdicts: ReadonlyMap<string, Verdict>;
}

/**
 * Folds one address's presences and commands, oldest first (docs/frames/reachable-inactivity.md,
 * "The fold"). A leave, a join while absent or left, a takeover or another session's join
 * resets it: active, no mutes, anchored at that presence. A rejoin keeps its run; a replay
 * starts a new one; neither changes activity or mutes. A command applies only from the
 * joined holder's own runtime, session and run, and never changes the holder or its run.
 */
export const foldStanding = (address: string, log: Iterable<Logged>): Standing => {
  let holder: Subscriber | undefined;
  let anchor: Anchor = { value: "active", t: 0, ts: "" };
  let mutes: ReadonlyArray<MuteScope> = [];
  const verdicts = new Map<string, Verdict>();
  for (const entry of log) {
    switch (entry.kind) {
      case "presence": {
        const { message } = entry;
        const presence = message.presence;
        if (message.from !== address || presence?.session === undefined) break;
        const continues =
          holder?.presence.status === "joined" &&
          presence.status === "joined" &&
          holder.presence.session === presence.session &&
          presence.takeover === undefined;
        if (!continues) {
          anchor = { value: "active", t: entry.t, ts: message.ts };
          mutes = [];
        }
        holder = {
          address,
          presence,
          joinId: message.id,
          since: message.ts,
          host: message.origin?.host,
          cwd: message.origin?.cwd,
        };
        break;
      }
      case "command": {
        const { command } = entry;
        if (command.address !== address) break;
        const verdict: Verdict =
          holder === undefined || holder.presence.status !== "joined"
            ? { status: "CONFLICT", reason: "not-joined" }
            : holder.presence.runtime !== command.runtime ||
                holder.presence.session !== command.session
              ? { status: "CONFLICT", reason: "not-holder" }
              : runOf(holder) !== command.run
                ? { status: "CONFLICT", reason: "stale-run" }
                : { status: "APPLIED" };
        if (!verdicts.has(entry.operation)) verdicts.set(entry.operation, verdict);
        if (verdict.status !== "APPLIED") break;
        if (command.activity !== undefined) {
          anchor = { value: command.activity, t: entry.t, ts: command.ts ?? "" };
        }
        if (command.mutes !== undefined) mutes = command.mutes;
        break;
      }
    }
  }
  return { holder, anchor, mutes, verdicts };
};

/** A direct message that reactivates its addressee: from someone else, naming it literally. */
export const qualifies = (message: Message, address: string) =>
  message.kind === "message" && message.from !== address && message.to.includes(address);

export type Activity = "active" | "inactive" | "unknown";

/** Activity at a cut; a reason accompanies unknown, and only unknown. */
export type ActivityAt =
  | { readonly activity: "active"; readonly activeSince?: string }
  | { readonly activity: "inactive" }
  | { readonly activity: "unknown"; readonly activityReason: ActivityReason };

/** Whether activity at a cut depends on direct mail after the anchor. */
export const needsScan = (standing: Standing) => standing.anchor.value === "inactive";

/**
 * Activity at a cut ("Activity at a cut"): the anchor, then the first qualifying direct message
 * after it; a damaged candidate or an incomplete scan is unknown.
 */
export const activityAt = (standing: Standing, scan: DirectScan | undefined): ActivityAt => {
  if (standing.anchor.value === "active") {
    return standing.anchor.ts === ""
      ? { activity: "active" }
      : { activity: "active", activeSince: standing.anchor.ts };
  }
  if (scan?.found !== undefined) return { activity: "active", activeSince: scan.found.ts };
  // Damage found is the more specific reason, so it wins over a capped scan.
  if (scan?.damaged === true) return { activity: "unknown", activityReason: "damaged-mail" };
  if (scan === undefined || !scan.complete) {
    return { activity: "unknown", activityReason: "incomplete-scan" };
  }
  return { activity: "inactive" };
};
