import { Ledger } from "@agent-bus/store/contract";
import { sealService } from "@habitat-ai/sdk/service";
import { Stream } from "effect";
import {
  type Context,
  definition,
  pairedDefinition,
  reconcileDefinition,
  type Station,
  switchDefinition,
} from "./service/base";
import { makeLedger, writerStores } from "./service/middleware/stores";
import {
  makeMailboxAccess,
  makeMailboxHints,
  makeOwnership,
  makeStanding,
  makeWakeAccess,
  orientationReader,
} from "./service/model/policy";
import { makeQueryExecution } from "./service/model/policy/query-execution.ts";
import { makeRecipientHints } from "./service/model/policy/recipient-hints";
import { makeWriterWake } from "./service/modules/wake/model/policy";
import { router } from "./service/router";

// Habitat constructs each managed handle separately. The coordination provider
// gives all four handles the same identity for this writer's lifetime.
const writers = new WeakMap<
  Context["deps"]["coordination"],
  Pick<Context["deps"], "native" | "store"> & { readonly scope: Context["scope"] }
>();

function writerScope(deps: Context["deps"]): Context["scope"] {
  const { coordination, native, store } = deps;
  const writer = writers.get(coordination);
  if (writer) {
    if (writer.store !== store || writer.native !== native) {
      throw new Error("Writer clients must share store and native bindings.");
    }
    return writer.scope;
  }
  const scope = createWriterScope(deps);
  writers.set(coordination, { native, store, scope });
  return scope;
}

function createWriterScope({ store, coordination, native }: Context["deps"]): Context["scope"] {
  const { opening, gateway } = store;
  const recipients = makeRecipientHints();
  const ledger = makeLedger(opening, recipients);
  // Stop new notifications during drain. An in-flight acknowledgement still settles.
  const changes = ledger.changes.pipe(Stream.interruptWhen(coordination.draining));
  const writer = Ledger.of({ ...ledger, changes });
  // Every station shares address invalidation and scan evidence. Only the resident drives delivery.
  const resident = { installation: store.installation, holdings: new Map<string, symbol>() };
  const hints = makeMailboxHints();
  const stations = new Map<string, Station>();
  const openStation = (installation: string) => {
    const ownership = makeOwnership(installation, ledger, resident);
    const { mailbox, delivery } = makeMailboxAccess(ownership, writer, coordination.permits, hints);
    const station = { ownership, mailbox };
    stations.set(installation, station);
    return { station, delivery };
  };
  const {
    station: { ownership },
    delivery,
  } = openStation(store.installation);
  const { orientation, records } = writerStores(ledger, gateway);
  const standing = makeStanding(ledger, orientation);
  const wake = makeWakeAccess(ownership, standing, writer, coordination.permits, delivery);
  return {
    ledger,
    orientation,
    station: (installation = store.installation) =>
      stations.get(installation) ?? openStation(installation).station,
    standing,
    noteDirect: recipients.note,
    wake: makeWriterWake(ownership, wake, writer, delivery, native, recipients.take),
    timedOrient: orientationReader(gateway, coordination.pool, records),
    queries: makeQueryExecution(gateway, coordination.pool, records),
  };
}

function project({ deps }: Pick<Context, "deps">) {
  return { deps, scope: writerScope(deps), config: {} };
}

// A caller can reuse its invocation object before the Effect runs.
function captureLocal(value: Context["invocation"]) {
  if ("installation" in value) throw new TypeError("This service only accepts local invocations.");
  return { actor: value.actor };
}

// Only trusted interactive ingress supplies a station. Never downgrade a bad binding to local.
function captureInvocation(value: Context["invocation"]) {
  if (!("installation" in value)) return captureLocal(value);
  const { actor, installation } = value;
  if (actor !== "interactive" || typeof installation !== "string" || !installation.trim())
    throw new TypeError("Invalid station invocation.");
  return { actor, installation };
}

// New procedures stay private until a caller explicitly needs them.
export const busService = sealService(definition, {
  view: {
    membership: {
      join: router.membership.join,
      takeover: router.membership.takeover,
      ownedAddresses: router.membership.ownedAddresses,
      leave: router.membership.leave,
    },
    messaging: {
      publish: router.messaging.publish,
      activity: router.messaging.activity,
    },
    orientation: {
      directory: router.orientation.directory,
      bulletin: router.orientation.bulletin,
      orient: router.orientation.orient,
    },
    mailbox: {
      ack: router.mailbox.ack,
      attention: router.mailbox.attention,
      read: router.mailbox.read,
      wait: router.mailbox.wait,
    },
    queries: {
      history: router.queries.history,
      list: router.queries.list,
      peers: router.queries.peers,
      run: router.queries.run,
      sparql: router.queries.sparql,
    },
    wake: {
      wake: router.wake.wake,
      observeWake: router.wake.observeWake,
      checkWakeBinding: router.wake.checkWakeBinding,
    },
  },
  project,
  captureInvocation,
});

export const pairedService = sealService(pairedDefinition, {
  view: { wake: { scan: router.wake.scan } },
  project,
  captureInvocation: captureLocal,
});

export const reconcileService = sealService(reconcileDefinition, {
  view: { wake: { reconcile: router.wake.reconcile } },
  project,
  captureInvocation: captureLocal,
});

export const switchService = sealService(switchDefinition, {
  view: { wake: { switchHome: router.wake.switchHome } },
  project,
  captureInvocation: captureLocal,
});
