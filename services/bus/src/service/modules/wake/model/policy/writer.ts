import type { Native, SwitchHandler } from "@agent-bus/native/contract";
import type { Ledger } from "@agent-bus/store/contract";
import { Effect } from "effect";
import type { Ownership, WakeAccess } from "../../../../model/policy";
import { type CodexDestinations, deliverOnce, type Holds } from "./codex";
import type { NativeDelivery } from "./delivery";
import { makeWakeObserver } from "./observation";
import { desktopInventory, residentSwitch } from "./switch";

/** Only the resident owns observation, reconciliation and the native switch. */
export function makeWriterWake(
  ownership: Ownership,
  wake: WakeAccess,
  writer: Ledger["Service"],
  deliverWake: NativeDelivery["deliverWake"],
  native: Native,
  takeDirect: () => Iterable<string>
) {
  const holds: Holds = new Map();
  const hints = { takeDirect, unserved: new Set<string>(), repeats: new Set<string>() };
  const local = { localPeers: ownership.localPeers, deliverWake };
  // Both authorized entry points share the binding, including an unavailable
  // handler. A failed enrollment stays closed for the life of this writer.
  let binding: { handle: SwitchHandler | undefined } | undefined;
  const resolveSwitch = () => {
    if (native.desktops !== undefined || !native.bindSwitch) return;
    binding ??= { handle: native.bindSwitch(residentSwitch) };
    return binding.handle;
  };
  let destinations: CodexDestinations | undefined;
  let prepare = Effect.void;
  return {
    observer: makeWakeObserver(wake),
    resolveSwitch,
    reconcile: Effect.fnUntraced(function* () {
      if (destinations === undefined) {
        if (native.desktops === undefined) {
          resolveSwitch();
          // A switch can rotate the connection between visits.
          destinations = native.currentCodex ?? (() => native);
        } else {
          // Reserve even on an idle first pass. Retain the checked reader so
          // route replacement withdraws the whole view until restart.
          const inventory = desktopInventory(native.desktops, ownership.installation);
          destinations = { inventory };
          const view = inventory();
          if (view) prepare = view.recoverHelpers(holds);
          yield* view === undefined
            ? Effect.logWarning("Codex Desktop inventory unavailable at first reconcile")
            : Effect.logInfo("Codex Desktop inventory loaded at first reconcile");
        }
      }
      // No mailbox lock or native visit may span a fixed provider replacement.
      yield* prepare;
      return yield* deliverOnce(local, destinations, holds, writer.recentRecipients, hints);
    }),
  };
}
