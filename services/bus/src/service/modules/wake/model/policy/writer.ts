import type { CodexConnections } from "@agent-bus/native/contract";
import type { Ledger } from "@agent-bus/store/contract";
import type { makeMailboxAccess, Ownership, WakeAccess } from "../../../../model/policy";
import { deliverOnce, type Holds } from "./codex";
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
  native: CodexConnections
) {
  const { deliverWake, deliverClaude } = makeDelivery(wake, writer, delivery);
  const sessionWake = makeSessionWake(ownership, writer.changes, deliverClaude);
  const holds: Holds = new Map();
  const local = { localPeers: ownership.localPeers, deliverWake };
  return {
    ...wakeOperations(sessionWake, makeWakeObserver(wake)),
    // Production still has exactly one installation-verified home.
    reconcile: () => deliverOnce(local, () => native, holds, writer.recentRecipients),
  };
}
