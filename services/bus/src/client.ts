import { sealService } from "@habitat-ai/sdk/service";
import type { RouterContractClient } from "@orpc/contract";
import { createRouterClient } from "@orpc/server";
import { Context as NativeContext, Stream } from "effect";
import { makeBus } from "../../../src/Bus.ts";
import { Ledger } from "../../../src/Ledger.ts";
import { QueryGateway } from "../../../src/Query.ts";
import { makeQueryExecution } from "../../../src/query-execution.ts";
import { type Context, definition } from "./service/base";
import { type Contract, contract } from "./service/contract";
import {
  makeMailboxAccess,
  makeOwnership,
  makeStanding,
  makeWakeAccess,
} from "./service/model/policy";
import { makeWriterWake } from "./service/modules/wake/model/policy";
import { router } from "./service/router";

export { type Contract, contract };
export type Client = RouterContractClient<Contract>;
type CreateClientOptions = Pick<Context, "deps" | "scope" | "invocation">;

// Bind once per writer, outside both the invocation and request context factories.
function writerScope({ store, coordination, native }: Context["deps"]): Context["scope"] {
  const ledger = NativeContext.get(store.context, Ledger);
  const gateway = NativeContext.get(store.context, QueryGateway);
  // Stop new notifications during drain. An in-flight acknowledgement still settles.
  const changes = ledger.changes.pipe(Stream.interruptWhen(coordination.draining));
  const writer = Ledger.of({ ...ledger, changes });
  const ownership = makeOwnership(store.installation, ledger);
  const { mailbox, delivery } = makeMailboxAccess(ownership, writer, coordination.permits);
  const standing = makeStanding(ledger, gateway);
  const wake = makeWakeAccess(ownership, standing, writer, coordination.permits, delivery);
  return {
    ownership,
    standing,
    mailbox,
    wake: makeWriterWake(ownership, wake, writer, delivery, native),
    bus: makeBus(ownership, coordination.permits),
    queries: makeQueryExecution(gateway, coordination.pool),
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
