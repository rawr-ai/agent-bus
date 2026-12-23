import { Context, Effect, Layer } from "effect";
import { McpServer } from "effect/ai";
import { Bus } from "./Bus.ts";
import { Ledger } from "./Ledger.ts";
import { mailboxOperations } from "./mailbox-operations.ts";
import { BusToolkit } from "./mcp-toolkit.ts";
import {
  membershipOperations,
  messagingOperations,
  orientationOperations,
  wakeOperations,
} from "./participant-operations.ts";
import { QueryGateway } from "./Query.ts";
import { makeQueryExecution } from "./query-execution.ts";

export { ownedAddresses } from "./participant-operations.ts";

const BusHandlers = BusToolkit.toLayer(
  Effect.gen(function* () {
    const bus = yield* Bus;
    const ledger = yield* Ledger;
    const gateway = yield* QueryGateway;
    const environment = Context.make(Bus, bus).pipe(
      Context.add(Ledger, ledger),
      Context.add(QueryGateway, gateway)
    );
    const mailbox = mailboxOperations(bus);
    const { pool, operations } = yield* makeQueryExecution;
    const orientation = orientationOperations(environment, pool);
    const membership = membershipOperations(bus, orientation.withOrientation);
    const messaging = messagingOperations(bus);
    const wake = wakeOperations(bus);
    return {
      bus_join: membership.join,
      bus_takeover: membership.takeover,
      bus_publish: messaging.publish,
      bus_activity: messaging.activity,
      bus_directory: orientation.directory,
      bus_bulletin: orientation.bulletin,
      bus_orient: orientation.orient,
      bus_attention: mailbox.attention,
      bus_read: mailbox.read,
      bus_wait: mailbox.wait,
      bus_ack: mailbox.ack,
      bus_wake: wake.wake,
      bus_observe_wake: wake.observeWake,
      bus_check_wake_binding: wake.checkWakeBinding,
      bus_owned_addresses: membership.ownedAddresses,
      bus_peers: operations.peers,
      bus_history: operations.history,
      bus_query: operations.sparql,
      bus_run_query: operations.run,
      bus_queries: operations.list,
      bus_leave: membership.leave,
    };
  })
);

/** In-process fixtures inject Bus directly. The installed listener receives Habitat registrations. */
export const registrations = McpServer.toolkit(BusToolkit).pipe(Layer.provide(BusHandlers));
