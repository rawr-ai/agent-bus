import { type MuteScope } from "@agent-bus/protocol/activity";
import { topicName } from "@agent-bus/protocol/identity";
import { type Message } from "@agent-bus/protocol/messages";
import { Effect } from "effect";
import type { Ledger } from "../../../../../../src/Ledger.ts";
import type { Pin } from "../../../../../../src/Query.ts";
import { activityAt, foldStanding, needsScan } from "./activity";
import type { OrientationStore } from "./orientation-store";
import { ambientRoutes, type Subscriber } from "./subscriptions";

/** Concern topics by directory id at one commit; undefined where the designation is unreadable. */
type Concerns = Map<
  string,
  ReadonlyArray<{ readonly id: string; readonly topic: string }> | undefined
>;

/** Shared by audience confirmation and wake delivery. Only a single pass retains lookups. */
export function makeStanding(
  ledger: Pick<Ledger["Service"], "log" | "direct">,
  store: Pick<OrientationStore, "directoryAt">
) {
  /** An address's standing and activity at commit `t`, from the one indexed basis. */
  const standingAt = (address: string, t: number, presenceCut?: Pin) =>
    Effect.gen(function* () {
      const standing = foldStanding(address, yield* ledger.log(t, presenceCut));
      const scan = needsScan(standing)
        ? yield* ledger.direct(address, standing.anchor.t, t)
        : undefined;
      return { activity: activityAt(standing, scan).activity, mutes: standing.mutes };
    });

  const ambientPass = () => {
    const concerns: Concerns = new Map();
    /** A directory's concerns at commit `t`, read once per pass; unreadable is undefined. */
    const concernsAt = (directory: string, t: number) =>
      Effect.gen(function* () {
        const key = JSON.stringify([t, directory]);
        if (concerns.has(key)) return concerns.get(key);
        const resolved = yield* store.directoryAt(t, directory).pipe(
          Effect.map((found) => found?.value.directory.concerns ?? []),
          Effect.orElseSucceed(() => undefined)
        );
        concerns.set(key, resolved);
        return resolved;
      });

    /**
     * Whether any ambient route escapes the mutes, with directory and concern mutes resolved at
     * commit `t`. A designation that can't be read covers nothing: muting errs toward contact.
     */
    const uncovered = (mutes: ReadonlyArray<MuteScope>, routes: ReadonlyArray<string>, t: number) =>
      Effect.gen(function* () {
        for (const route of routes) {
          if (route === "*") {
            if (!mutes.some((mute) => mute.scope === "programme")) return true;
            continue;
          }
          const topic = route.slice(1);
          if (mutes.some((mute) => mute.scope === "topic" && mute.topic === topic)) continue;
          let covered = false;
          for (const mute of mutes) {
            if (mute.scope !== "directory" && mute.scope !== "concern") continue;
            const registered = yield* concernsAt(mute.directory, t);
            covered =
              registered?.some(
                (concern) =>
                  (mute.scope === "directory" || concern.id === mute.concern) &&
                  topicName(concern.topic) === topic
              ) ?? false;
            if (covered) break;
          }
          if (!covered) return true;
        }
        return false;
      });

    return (
      state: Effect.Success<ReturnType<typeof standingAt>>,
      peer: Subscriber,
      message: Pick<Message, "to">,
      t: number
    ) => {
      if (state.activity === "inactive") return Effect.succeed(false);
      if (state.mutes.length === 0) return Effect.succeed(true);
      return uncovered(state.mutes, ambientRoutes(message, peer), t);
    };
  };

  return { standingAt, ambientPass };
}

export type StandingPolicy = ReturnType<typeof makeStanding>;
