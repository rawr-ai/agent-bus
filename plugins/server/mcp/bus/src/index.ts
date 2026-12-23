import { busService } from "@agent-bus/bus/client";
import { defineServerMcpPlugin, useService } from "@habitat-ai/sdk/plugins/server/mcp";
import { Effect, Layer, Schema } from "effect";
import { McpServer } from "effect/ai";
import {
  InvalidAssociations,
  InvalidQuery,
  InvalidTopics,
  LedgerError,
  NotJoined,
  NotOwner,
  PresenceConflict,
  QueryCapacity,
} from "../../../../../src/domain.ts";
import { BusToolkit as tools } from "../../../../../src/mcp-toolkit.ts";

const isAddress = Schema.is(Schema.Struct({ address: Schema.String }));
const isRecovery = Schema.is(Schema.Struct({ code: InvalidQuery.fields.code }));

function toolFailure(
  error: unknown
): Effect.Effect<
  never,
  | InvalidTopics
  | InvalidAssociations
  | PresenceConflict
  | InvalidQuery
  | LedgerError
  | NotJoined
  | NotOwner
  | QueryCapacity
> {
  if (error instanceof Error && "defined" in error && error.defined === true && "code" in error) {
    const { message } = error;
    switch (error.code) {
      case "INVALID_QUERY":
        return Effect.fail(
          new InvalidQuery({
            message,
            ...("data" in error && isRecovery(error.data) && error.data.code
              ? { code: error.data.code }
              : {}),
          })
        );
      case "LEDGER_ERROR":
        return Effect.fail(new LedgerError({ message }));
      case "QUERY_CAPACITY":
        return Effect.fail(new QueryCapacity({ message }));
      case "INVALID_TOPICS":
        return Effect.fail(new InvalidTopics({ message }));
      case "INVALID_ASSOCIATIONS":
        return Effect.fail(new InvalidAssociations({ message }));
      case "PRESENCE_CONFLICT":
        if (!("data" in error && isAddress(error.data))) break;
        return Effect.fail(new PresenceConflict({ address: error.data.address, message }));
      case "NOT_JOINED":
        if (!("data" in error && isAddress(error.data))) break;
        return Effect.fail(new NotJoined({ address: error.data.address, message }));
      case "NOT_OWNER":
        if (!("data" in error && isAddress(error.data))) break;
        return Effect.fail(new NotOwner({ address: error.data.address, message }));
    }
  }
  return Effect.die(new Error("The Bus service returned an unexpected failure."));
}

export const busMcp = defineServerMcpPlugin({
  capability: "bus",
  services: { bus: useService(busService) },
  register({ clients }) {
    const client = () => clients.bus.withInvocation({ invocation: { actor: "interactive" } });
    const invoke = <A, E>(run: () => Effect.Effect<A, E>) =>
      Effect.suspend(run).pipe(Effect.catch(toolFailure));
    const handlers = tools.toLayer({
      bus_join: (args) => invoke(() => client().membership.join(args)),
      bus_takeover: (args) => invoke(() => client().membership.takeover(args)),
      bus_owned_addresses: (args) => invoke(() => client().membership.ownedAddresses(args)),
      bus_leave: (args) => invoke(() => client().membership.leave(args)),
      bus_publish: (args) => invoke(() => client().messaging.publish(args)),
      bus_activity: (args) => invoke(() => client().messaging.activity(args)),
      bus_directory: (args) => invoke(() => client().orientation.directory(args)),
      bus_bulletin: (args) => invoke(() => client().orientation.bulletin(args)),
      bus_orient: (args) => invoke(() => client().orientation.orient(args)),
      bus_wake: (args) => invoke(() => client().wake.wake(args)),
      bus_observe_wake: (args) => invoke(() => client().wake.observeWake(args)),
      bus_check_wake_binding: (args) => invoke(() => client().wake.checkWakeBinding(args)),
      bus_ack: (args) => invoke(() => client().mailbox.ack(args)),
      bus_attention: (args) => invoke(() => client().mailbox.attention(args)),
      bus_read: (args) => invoke(() => client().mailbox.read(args)),
      bus_wait: (args) => invoke(() => client().mailbox.wait(args)),
      bus_peers: () => invoke(() => client().queries.peers()),
      bus_history: (args) => invoke(() => client().queries.history(args)),
      bus_query: (args) => invoke(() => client().queries.sparql(args)),
      bus_run_query: (args) => invoke(() => client().queries.run(args)),
      bus_queries: () => invoke(() => client().queries.list()),
    });
    return McpServer.toolkit(tools).pipe(Layer.provide(handlers));
  },
});
