import { Ledger } from "@agent-bus/store/contract";
import { sealService } from "@habitat-ai/sdk/service";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext, Stream } from "effect";
import {
  type Context,
  definition,
  pairedDefinition,
  reconcileDefinition,
  switchDefinition,
} from "./service/base";
import type { Contract } from "./service/contract";
import { makeLedger, writerStores } from "./service/middleware/stores";
import {
  makeMailboxAccess,
  makeOwnership,
  makeStanding,
  makeWakeAccess,
  orientationReader,
} from "./service/model/policy";
import { makeQueryExecution } from "./service/model/policy/query-execution.ts";
import {
  desktopInventory,
  makeWriterWake,
  residentSwitch,
} from "./service/modules/wake/model/policy";
import { router } from "./service/router";

export type Client = RouterContractClient<Contract>;
type CreateClientOptions = Pick<Context, "deps" | "scope" | "invocation">;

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
  const switchHome =
    native.desktops === undefined ? native.bindSwitch?.(residentSwitch) : undefined;
  const destinations =
    native.desktops === undefined
      ? (native.currentCodex ?? (() => native))
      : { inventory: desktopInventory(native.desktops, store.installation, native) };
  const { opening, gateway } = store;
  const ledger = makeLedger(opening);
  // Stop new notifications during drain. An in-flight acknowledgement still settles.
  const changes = ledger.changes.pipe(Stream.interruptWhen(coordination.draining));
  const writer = Ledger.of({ ...ledger, changes });
  const ownership = makeOwnership(store.installation, ledger);
  const { mailbox, delivery } = makeMailboxAccess(ownership, writer, coordination.permits);
  const { orientation, records } = writerStores(ledger, gateway);
  const standing = makeStanding(ledger, orientation);
  const wake = makeWakeAccess(ownership, standing, writer, coordination.permits, delivery);
  return {
    ledger,
    orientation,
    ownership,
    standing,
    mailbox,
    switchHome,
    wake: makeWriterWake(ownership, wake, writer, delivery, destinations),
    timedOrient: orientationReader(gateway, coordination.pool, records),
    queries: makeQueryExecution(gateway, coordination.pool, records),
  };
}

function context({ deps, scope, invocation }: CreateClientOptions): Context {
  return { deps, scope, config: {}, invocation, provided: {} };
}

export function createClient(options: CreateClientOptions): Client {
  return createRouterClient(router, {
    context: { ...context(options), "effect/context": NativeContext.empty() },
  });
}

// Each managed client uses the same selection for its contract and native router.
// New procedures stay private until a caller explicitly needs them.
const interactive = {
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
};
const paired = { wake: { scan: router.wake.scan } };
const reconciliation = { wake: { reconcile: router.wake.reconcile } };
const switching = { wake: { switchHome: router.wake.switchHome } };

export const busService = sealService(definition, {
  contract: interactive,
  construct: ({ clients, deps }) => {
    const scope = writerScope(deps);
    return {
      kind: "service.client.construction-bound",
      serviceId: definition.id,
      withInvocation: ({ invocation }) =>
        clients.bind({
          context: () => context({ deps, scope, invocation }),
          createNativeClient: (options) => createRouterClient(interactive, options),
        }),
    };
  },
});

export const pairedService = sealService(pairedDefinition, {
  contract: paired,
  construct: ({ clients, deps }) => {
    const scope = writerScope(deps);
    return {
      kind: "service.client.construction-bound",
      serviceId: pairedDefinition.id,
      withInvocation: ({ invocation }) =>
        clients.bind({
          context: () => context({ deps, scope, invocation }),
          createNativeClient: (options) => createRouterClient(paired, options),
        }),
    };
  },
});

export const reconcileService = sealService(reconcileDefinition, {
  contract: reconciliation,
  construct: ({ clients, deps }) => {
    const scope = writerScope(deps);
    return {
      kind: "service.client.construction-bound",
      serviceId: reconcileDefinition.id,
      withInvocation: ({ invocation }) =>
        clients.bind({
          context: () => context({ deps, scope, invocation }),
          createNativeClient: (options) => createRouterClient(reconciliation, options),
        }),
    };
  },
});

export const switchService = sealService(switchDefinition, {
  contract: switching,
  construct: ({ clients, deps }) => {
    const scope = writerScope(deps);
    return {
      kind: "service.client.construction-bound",
      serviceId: switchDefinition.id,
      withInvocation: ({ invocation }) =>
        clients.bind({
          context: () => context({ deps, scope, invocation }),
          createNativeClient: (options) => createRouterClient(switching, options),
        }),
    };
  },
});
