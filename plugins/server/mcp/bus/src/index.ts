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
import {
  acceptsJoin,
  acceptsPublish,
  acceptsRead,
  projectStation,
  stationInstructions,
  stationJoin,
  stationNames,
} from "./station-scope";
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
type Caller = "resident" | { readonly installation: string; readonly dispatch: boolean };
const BusCaller = Context.Reference<Caller | undefined>("agent-bus/mcp/caller", {
  defaultValue: () => undefined,
});

export const residentCaller = BusCaller.context("resident");
export const stationMcp = (dispatch: boolean) => ({
  project: projectStation(dispatch),
  instructions: stationInstructions(dispatch),
  caller: (installation: string) => BusCaller.context({ installation, dispatch }),
});

const visible = McpServer.visibility(({ target }) =>
  Effect.map(
    BusCaller,
    (caller) => caller === "resident" || (caller !== undefined && stationNames.has(target))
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
    // Takeover can claim a free address, so both paths need the same guard.
    const claim = <A, E extends ServiceError>(
      args: typeof tools.tools.bus_join.parametersSchema.Type,
      run: (client: View) => Effect.Effect<A, E>
    ) =>
      Effect.flatMap(BusCaller, (caller) =>
        caller && caller !== "resident" && !acceptsJoin(args, caller.dispatch)
          ? Effect.fail(new InvalidQuery({ message: stationJoin(caller.dispatch) }))
          : invoke(run)
      );
    const handlers = tools.toLayer({
      bus_join: (args) => claim(args, (client) => client.membership.join(args)),
      bus_takeover: (args) => claim(args, (client) => client.membership.takeover(args)),
      bus_owned_addresses: (args) => invoke((client) => client.membership.ownedAddresses(args)),
      bus_leave: (args) => invoke((client) => client.membership.leave(args)),
      bus_publish: (args) =>
        Effect.flatMap(BusCaller, (caller) =>
          caller !== "resident" && !acceptsPublish(args)
            ? Effect.fail(
                new InvalidQuery({
                  message: "Private publication requires a lowercase UUIDv7 operation.",
                })
              )
            : invoke((client) => client.messaging.publish(args))
        ),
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
          caller !== "resident" && !acceptsRead(args)
            ? Effect.fail(
                new InvalidQuery({
                  message: "Private reads require readId and bounded maxResultBytes.",
                })
              )
            : invoke((client) => client.mailbox.read(args))
        ),
      bus_wait: (args) =>
        Effect.flatMap(BusCaller, (caller) =>
          caller !== "resident" && !acceptsRead(args)
            ? Effect.fail(
                new InvalidQuery({
                  message: "Private waits require readId and bounded maxResultBytes.",
                })
              )
            : invoke((client) => client.mailbox.wait(args))
        ),
      bus_peers: () => invoke((client) => client.queries.peers()),
      bus_history: (args) => invoke((client) => client.queries.history(args)),
      bus_query: (args) => invoke((client) => client.queries.sparql(args)),
      bus_run_query: (args) => invoke((client) => client.queries.run(args)),
      bus_queries: () => invoke((client) => client.queries.list()),
    });
    return McpServer.toolkit(tools).pipe(Layer.provide(handlers), Layer.provide(visible.layer));
  },
});
