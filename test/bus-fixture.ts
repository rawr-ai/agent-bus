import { hostname } from "node:os";
import { addressPermits } from "@agent-bus/coordination/providers/memory/permits";
import { Ledger, QueryGateway } from "@agent-bus/store/contract";
import { Context, Effect, Layer } from "effect";
import { makeOriginFor } from "../resources/native/providers/codex/origin.ts";
import {
  makeOrientationStore,
  records,
} from "../services/bus/src/service/db/stores/orientation.ts";
import {
  makeMailboxAccess,
  makeOwnership,
  makeStanding,
  makeWakeAccess,
  type Ownership,
} from "../services/bus/src/service/model/policy/index.ts";
import { OrientationRecords } from "../services/bus/src/service/model/policy/orientation-store";
import { makeMembership } from "../services/bus/src/service/modules/membership/model/policy/index.ts";
import { makeMessaging } from "../services/bus/src/service/modules/messaging/model/policy/index.ts";
import { MAX_STORED_ENTRY_BYTES } from "../services/bus/src/service/modules/messaging/model/policy/stored-entry.ts";
import { makeDesignation } from "../services/bus/src/service/modules/orientation/model/policy/index.ts";
import {
  makeDelivery,
  makeSessionWake,
  makeWakeObserver,
} from "../services/bus/src/service/modules/wake/model/policy/index.ts";

export type { JoinInput } from "../services/bus/src/service/modules/membership/model/policy/index.ts";

/** Direct tests share ownership and address locks across mailbox, membership, messaging and wake. */
export class BusFixture extends Context.Service<
  BusFixture,
  {
    readonly designation: (
      store: Ledger["Service"],
      gateway: QueryGateway["Service"]
    ) => ReturnType<typeof makeDesignation>;
  } & ReturnType<typeof makeMembership> &
    ReturnType<typeof makeMessaging> &
    ReturnType<typeof makeWakeObserver> &
    Pick<Ownership, "peers" | "localPeers"> &
    Pick<ReturnType<typeof makeDelivery>, "deliver" | "deliverWake"> & {
      readonly wake: ReturnType<typeof makeSessionWake>;
    } & Pick<ReturnType<typeof makeMailboxAccess>, "mailbox">
>()("agent-bus/test/BusFixture") {}

export const layerBus = (
  installation: string,
  hostOf = hostname,
  storedEntryBytes = MAX_STORED_ENTRY_BYTES,
  noteDirect?: (address: string, t: number, installation: string) => void
) =>
  Layer.effect(
    BusFixture,
    Effect.gen(function* () {
      const ledger = yield* Ledger;
      const gateway = yield* QueryGateway;
      const permits = addressPermits();
      const ownership = makeOwnership(installation, ledger);
      const standing = makeStanding(ledger, makeOrientationStore(ledger, gateway));
      const locateOrigin = makeOriginFor(hostOf);
      const { mailbox, delivery } = makeMailboxAccess(ownership, ledger, permits);
      const wake = makeWakeAccess(ownership, standing, ledger, permits, delivery);
      const observer = makeWakeObserver(wake);
      const { deliver, deliverWake, deliverClaude } = makeDelivery(wake, ledger, delivery);
      const sessionWake = makeSessionWake(ownership, ledger.changes, deliverClaude);
      const membership = makeMembership(ownership, ledger, permits, locateOrigin);
      const messaging = makeMessaging(
        ownership,
        ledger,
        permits,
        standing,
        locateOrigin,
        noteDirect,
        storedEntryBytes
      );
      return BusFixture.of({
        designation: (store, gateway) =>
          makeDesignation(ownership, permits, makeOrientationStore(store, gateway), locateOrigin),
        peers: ownership.peers,
        localPeers: ownership.localPeers,
        deliver,
        deliverWake,
        wake: sessionWake,
        ...observer,
        ...membership,
        ...messaging,
        mailbox,
      });
    })
  ).pipe(Layer.merge(Layer.succeed(OrientationRecords, records)));
