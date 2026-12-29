import type { Ledger } from "@agent-bus/store/contract";
import { Effect } from "effect";
import type { makeMailboxAccess, Ownership, WakeAccess } from "../../../../model/policy";
import { type CodexDestinations, deliverOnce, type Holds } from "./codex";
import { makeDelivery } from "./delivery";
import { makeWakeObserver } from "./observation";
import { wakeOperations } from "./operations";
import { makeSessionWake } from "./session";

/** Share scan evidence, marks and retry state across invocations for this writer. */
export function makeWriterWake(
  ownership: Ownership,
  wake: WakeAccess,
  writer: Ledger["Service"],
  delivery: ReturnType<typeof makeMailboxAccess>["delivery"],
  destinations: CodexDestinations
) {
  const { deliverWake, deliverClaude } = makeDelivery(wake, writer, delivery);
  const sessionWake = makeSessionWake(ownership, writer.changes, deliverClaude);
  const holds: Holds = new Map();
  const local = { localPeers: ownership.localPeers, deliverWake };
  let inventoryObserved = false;
  return {
    ...wakeOperations(sessionWake, makeWakeObserver(wake)),
    reconcile: Effect.fnUntraced(function* () {
      if (typeof destinations !== "function" && !inventoryObserved) {
        inventoryObserved = true;
        yield* destinations.inventory() === undefined
          ? Effect.logWarning("Codex Desktop inventory unavailable at first reconcile")
          : Effect.logInfo("Codex Desktop inventory loaded at first reconcile");
      }
      return yield* deliverOnce(local, destinations, holds, writer.recentRecipients);
    }),
  };
}
