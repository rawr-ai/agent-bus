import { busService } from "@agent-bus/bus/client";
import { defineServerMcpPlugin, useService } from "@habitat-ai/sdk/plugins/server/mcp";
import { Effect, Layer } from "effect";
import { McpServer, Toolkit } from "effect/ai";
import { InvalidQuery, LedgerError, NotJoined, NotOwner } from "../../../../../src/domain.ts";
import { Read } from "../../../../../src/mcp-tools.ts";

const tools = Toolkit.make(Read);

function readFailure(
  error: unknown,
  address: string
): Effect.Effect<never, InvalidQuery | LedgerError | NotJoined | NotOwner> {
  if (error instanceof Error && "defined" in error && error.defined === true && "code" in error) {
    const { message } = error;
    switch (error.code) {
      case "INVALID_QUERY":
        return Effect.fail(new InvalidQuery({ message }));
      case "LEDGER_ERROR":
        return Effect.fail(new LedgerError({ message }));
      case "NOT_JOINED":
        return Effect.fail(new NotJoined({ address, message }));
      case "NOT_OWNER":
        return Effect.fail(new NotOwner({ address, message }));
    }
  }
  return Effect.die(new Error("The mailbox service returned an unexpected failure."));
}

export const busMcp = defineServerMcpPlugin({
  capability: "bus",
  services: { bus: useService(busService) },
  register({ clients }) {
    const handlers = tools.toLayer({
      bus_read: (args) =>
        Effect.suspend(() =>
          clients.bus.withInvocation({ invocation: { actor: "interactive" } }).mailbox.read(args)
        ).pipe(Effect.catch((error) => readFailure(error, args.address))),
    });
    return McpServer.toolkit(tools).pipe(Layer.provide(handlers));
  },
});
