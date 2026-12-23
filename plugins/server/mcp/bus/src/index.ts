import { busService } from "@agent-bus/bus/client";
import { defineServerMcpPlugin, useService } from "@habitat-ai/sdk/plugins/server/mcp";
import { Effect, Layer, Schema } from "effect";
import { McpServer, Toolkit } from "effect/ai";
import {
  InvalidQuery,
  LedgerError,
  NotJoined,
  NotOwner,
  QueryCapacity,
} from "../../../../../src/domain.ts";
import {
  Ack,
  Attention,
  History,
  ListPeers,
  Queries,
  Query,
  Read,
  RunQuery,
  Wait,
} from "../../../../../src/mcp-tools.ts";

const tools = Toolkit.make(
  Attention,
  Read,
  Wait,
  Ack,
  ListPeers,
  History,
  Query,
  RunQuery,
  Queries
);

const isAddress = Schema.is(Schema.Struct({ address: Schema.String }));
const isRecovery = Schema.is(Schema.Struct({ code: InvalidQuery.fields.code }));

function toolFailure(
  error: unknown
): Effect.Effect<never, InvalidQuery | LedgerError | NotJoined | NotOwner | QueryCapacity> {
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
