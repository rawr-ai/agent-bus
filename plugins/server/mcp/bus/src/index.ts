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
import { Context, Effect, Layer, Schema } from "effect";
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

/** Set by the admitting HTTP listener for this request only. A missing caller has no tools. */
type Caller = "resident" | { readonly installation: string };
const BusCaller = Context.Reference<Caller | undefined>("agent-bus/mcp/caller", {
  defaultValue: () => undefined,
});

// The carrier counts both copies of the result. Leave room for MCP framing on
// the 8 MiB station transport. Refuse oversize requests before they can commit.
const stationReadLimit = 4 * 1024 * 1024;
const stationInstructions = `Use bus_join for this installation. A consuming bus_read requires a readId and maxResultBytes up to ${stationReadLimit}. Use the nextReadId from your previous result. On a lost reply retry with the same readId and allowance. Peek is unavailable.`;

export const residentCaller = BusCaller.context("resident");
export const stationMcp = {
  instructions: stationInstructions,
  caller: (installation: string) => BusCaller.context({ installation }),
};

const visible = McpServer.visibility(({ target }) =>
  Effect.map(
    BusCaller,
    (caller) =>
      caller === "resident" ||
      (caller !== undefined && (target === "bus_join" || target === "bus_read"))
  )
);

export const busMcp = defineServerMcpPlugin({
  capability: "bus",
  services,
  register({ clients }) {
    const invoke = <A, E extends ServiceError>(run: (client: View) => Effect.Effect<A, E>) =>
      Effect.flatMap(BusCaller, (caller) => {
        if (caller === undefined) return Effect.die(new Error("Missing Bus caller."));
        const invocation =
          caller === "resident"
            ? { actor: "interactive" as const }
            : { actor: "interactive" as const, installation: caller.installation };
        return run(clients.bus.withInvocation({ invocation }));
      }).pipe(Effect.catch(toolFailure));
    const handlers = tools.toLayer({
      bus_join: (args) => invoke((client) => client.membership.join(args)),
      bus_takeover: (args) => invoke((client) => client.membership.takeover(args)),
      bus_owned_addresses: (args) => invoke((client) => client.membership.ownedAddresses(args)),
      bus_leave: (args) => invoke((client) => client.membership.leave(args)),
      bus_publish: (args) => invoke((client) => client.messaging.publish(args)),
      bus_activity: (args) => invoke((client) => client.messaging.activity(args)),
      bus_directory: (args) => invoke((client) => client.orientation.directory(args)),
      bus_bulletin: (args) => invoke((client) => client.orientation.bulletin(args)),
      bus_orient: (args) => invoke((client) => client.orientation.orient(args)),
      bus_wake: (args) => invoke((client) => client.wake.wake(args)),
      bus_observe_wake: (args) => invoke((client) => client.wake.observeWake(args)),
      bus_check_wake_binding: (args) => invoke((client) => client.wake.checkWakeBinding(args)),
      bus_ack: (args) => invoke((client) => client.mailbox.ack(args)),
      bus_attention: (args) => invoke((client) => client.mailbox.attention(args)),
      bus_read: (args) =>
        Effect.flatMap(BusCaller, (caller) =>
          caller !== "resident" &&
          (!args.readId ||
            args.peek ||
            args.maxResultBytes === undefined ||
            args.maxResultBytes > stationReadLimit)
            ? Effect.fail(
                new InvalidQuery({
                  message: stationInstructions,
                })
              )
            : invoke((client) => client.mailbox.read(args))
        ),
      bus_wait: (args) => invoke((client) => client.mailbox.wait(args)),
      bus_peers: () => invoke((client) => client.queries.peers()),
      bus_history: (args) => invoke((client) => client.queries.history(args)),
      bus_query: (args) => invoke((client) => client.queries.sparql(args)),
      bus_run_query: (args) => invoke((client) => client.queries.run(args)),
      bus_queries: () => invoke((client) => client.queries.list()),
    });
    return McpServer.toolkit(tools).pipe(Layer.provide(handlers), Layer.provide(visible.layer));
  },
});
