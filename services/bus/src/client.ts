import { Ledger } from "@agent-bus/store/contract";
import { sealService } from "@habitat-ai/sdk/service";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext, Stream } from "effect";
import { type Context, definition } from "./service/base";
import { type Contract, contract } from "./service/contract";
import { makeLedger, writerStores } from "./service/middleware/stores";
import {
  makeMailboxAccess,
  makeOwnership,
  makeStanding,
  makeWakeAccess,
  orientationReader,
} from "./service/model/policy";
import { makeQueryExecution } from "./service/model/policy/query-execution.ts";
import { makeWriterWake, residentSwitch } from "./service/modules/wake/model/policy";
import { router } from "./service/router";

export type Client = RouterContractClient<Contract>;
type CreateClientOptions = Pick<Context, "deps" | "scope" | "invocation">;

// Bind once per writer, outside both the invocation and request context factories.
function writerScope({ store, coordination, native }: Context["deps"]): Context["scope"] {
  const switchHome = native.bindSwitch?.(residentSwitch);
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
    // The installed writer still uses its one verified home for all local joins.
    wake: makeWriterWake(ownership, wake, writer, delivery, native.currentCodex ?? (() => native)),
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

export const busService = sealService(definition, {
  contract,
  construct: ({ clients, deps }) => {
    const scope = writerScope(deps);
    return {
      kind: "service.client.construction-bound",
      serviceId: definition.id,
      withInvocation: ({ invocation }) =>
        clients.bind({
          context: () => context({ deps, scope, invocation }),
          createNativeClient: (options) => createRouterClient(router, options),
        }),
    };
  },
});
