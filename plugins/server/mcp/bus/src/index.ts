import { busService } from "@agent-bus/bus/client";
import {
  InvalidAssociations,
  InvalidQuery,
  InvalidTopics,
  LedgerError,
  NotJoined,
  NotOwner,
  PresenceConflict,
  QueryCapacity,
} from "@agent-bus/protocol/errors";
import {
  defineServerMcpPlugin,
  type ServerMcpPluginContext,
  useService,
} from "@habitat-ai/sdk/plugins/server/mcp";
import { isDefinedError } from "@orpc/client";
import { Effect, Layer, Schema } from "effect";
import { McpServer } from "effect/ai";
import { BusToolkit as tools } from "./toolkit.ts";

const isAddress = Schema.is(Schema.Struct({ address: Schema.String }));
const isRecovery = Schema.is(Schema.Struct({ code: InvalidQuery.fields.code }));

const services = { bus: useService(busService) };
type BoundBus = ServerMcpPluginContext<typeof services>["clients"]["bus"];
type View = ReturnType<BoundBus["withInvocation"]>;
type Calls = { [K in keyof View]: View[K][keyof View[K]] }[keyof View];
type ServiceError = Effect.Error<ReturnType<Calls>>;

function toolFailure(
  error: ServiceError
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
  if (isDefinedError(error)) {
    const { message } = error;
    switch (error.code) {
      case "INVALID_QUERY":
        return Effect.fail(
          new InvalidQuery({
            message,
            ...(isRecovery(error.data) && error.data.code ? { code: error.data.code } : {}),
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
        if (!isAddress(error.data)) break;
        return Effect.fail(new PresenceConflict({ address: error.data.address, message }));
      case "NOT_JOINED":
        if (!isAddress(error.data)) break;
        return Effect.fail(new NotJoined({ address: error.data.address, message }));
      case "NOT_OWNER":
        if (!isAddress(error.data)) break;
        return Effect.fail(new NotOwner({ address: error.data.address, message }));
    }
  }
  return Effect.die(new Error("The Bus service returned an unexpected failure."));
}

export const busMcp = defineServerMcpPlugin({
  capability: "bus",
  services,
  register({ clients }) {
    const client = () => clients.bus.withInvocation({ invocation: { actor: "interactive" } });
    const invoke = <A, E extends ServiceError>(run: () => Effect.Effect<A, E>) =>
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
