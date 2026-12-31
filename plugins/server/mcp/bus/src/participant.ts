import { carrierBytes } from "@agent-bus/protocol/carrier";
import { CurrentJoined, JoinInput } from "@agent-bus/protocol/commands";
import { ReadInput, ReadResult } from "@agent-bus/protocol/mailbox";
import { defineServerMcpPlugin } from "@habitat-ai/sdk/plugins/server/mcp";
import { Cause, Effect, Option, Schema } from "effect";
import { type McpClient, type McpClientError, McpSchema, McpServer } from "effect/ai";

import { acceptsJoin, acceptsRead, keyedRead, manualJoin } from "./station-scope";

const isToolError = Schema.is(McpSchema.ToolErrorInfo);
const isProperties = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const join = Schema.decodeUnknownOption(JoinInput, { onExcessProperty: "error" });
const read = Schema.decodeUnknownOption(ReadInput, { onExcessProperty: "error" });
const joined = Schema.decodeUnknownOption(CurrentJoined, { onExcessProperty: "error" });
const batch = Schema.decodeUnknownOption(ReadResult, { onExcessProperty: "error" });

function matchesJoin(value: unknown, input: typeof JoinInput.Type) {
  const result = joined(value);
  return (
    Option.isSome(result) &&
    result.value.address === input.address &&
    result.value.hooked === undefined &&
    Number.isSafeInteger(result.value.cursor) &&
    result.value.cursor >= 0
  );
}

function matchesRead(value: unknown, input: typeof ReadInput.Type) {
  const result = batch(value);
  if (Option.isNone(result)) return false;
  const { messages, receipt, nextReadId } = result.value;
  if (
    nextReadId === input.readId ||
    (input.limit !== undefined && messages.length > input.limit) ||
    (input.maxResultBytes !== undefined && carrierBytes(result.value) > input.maxResultBytes)
  )
    return false;
  if (messages.length === 0) return receipt === undefined;
  return (
    receipt !== undefined &&
    receipt.readId === input.readId &&
    receipt.through > receipt.from &&
    receipt.basis === undefined &&
    receipt.served === undefined
  );
}

// The SDK validates structuredContent against the success schema even on
// errors. Keep local failures text-only and never expose transport diagnostics.
const refusal = (text: string) =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text }],
  });

function uncertain(category: string, readId?: string) {
  return refusal(
    readId
      ? `${category} The read outcome is uncertain. In the same run of joins, repeat the same read with readId ${readId} and the same allowance.`
      : `${category} The join outcome is uncertain. Ask the operator to check whether this session holds the address before joining again.`
  );
}

function failure({ reason }: McpClientError.McpClientError, readId?: string) {
  if (
    reason._tag === "ProtocolError" ||
    (reason._tag === "HttpError" && reason.code !== undefined)
  ) {
    if (reason.code === -32602) return refusal("The authority rejected the tool arguments.");
    return uncertain("The station received an MCP protocol error.", readId);
  }
  if (reason._tag === "HttpError") {
    if (reason.status === 403)
      return refusal("Station authentication was refused. Check station enrollment.");
    if (reason.status === 412)
      return refusal(
        "The station target no longer matches the authority. Check the installation and ledger binding."
      );
    if (reason.status === 400 || reason.status === 413)
      return refusal(
        "The authority rejected the station request. Check the protocol and request size."
      );
    return uncertain("The authority returned an HTTP error.", readId);
  }
  if (reason._tag === "TimeoutError") return uncertain("The station request timed out.", readId);
  if (reason._tag === "TransportError")
    return uncertain("The station lost contact with the authority.", readId);
  return uncertain("The station could not confirm the authority response.", readId);
}

// The authority supplies both descriptors and both result channels. This
// station has no local Bus handlers, writer clients or installation services.
export function participantMcp(
  client: McpClient.McpClient,
  tools: ReadonlyArray<McpSchema.Tool>,
  stopping: Effect.Effect<void>
) {
  const member = tools.find(({ name }) => name === "bus_join");
  const inbox = tools.find(({ name }) => name === "bus_read");
  if (
    !member ||
    !inbox ||
    tools.length !== 2 ||
    !inbox.inputSchema.properties?.readId ||
    !inbox.inputSchema.properties.maxResultBytes ||
    !isProperties(inbox.outputSchema?.properties) ||
    !inbox.outputSchema.properties.receipt ||
    !inbox.outputSchema.properties.nextReadId ||
    !isProperties(member.outputSchema?.properties) ||
    !member.outputSchema.properties.nextReadId
  )
    throw new Error("Expected bus_join and recoverable bus_read at the station endpoint.");
  return defineServerMcpPlugin({
    capability: "bus",
    services: {},
    register: () =>
      McpServer.toolSource({
        owns: (name) => name === member.name || name === inbox.name,
        list: Effect.succeed(tools),
        call: (name, args) => {
          let readId: string | undefined;
          let matches: (value: unknown) => boolean;
          if (name === member.name) {
            const decoded = join(args);
            if (Option.isNone(decoded) || !acceptsJoin(decoded.value))
              return Effect.fail(new McpSchema.InvalidParams({ message: manualJoin }));
            matches = (value) => matchesJoin(value, decoded.value);
          } else if (name === inbox.name) {
            const decoded = read(args);
            if (Option.isNone(decoded) || !acceptsRead(decoded.value))
              return Effect.fail(new McpSchema.InvalidParams({ message: keyedRead }));
            readId = decoded.value.readId;
            matches = (value) => matchesRead(value, decoded.value);
          } else return Effect.fail(new Cause.NoSuchElementError());
          return client
            .callTool(
              { tool: name === member.name ? member : inbox, arguments: args },
              { timeout: "30 seconds" }
            )
            .pipe(
              Effect.match({
                onFailure: (error) => failure(error, readId),
                onSuccess: (result) => {
                  if (result.isError) {
                    // A handler can fail internally after committing the operation.
                    const info = result._meta?.[McpSchema.TOOL_ERROR_META_KEY];
                    return isToolError(info) && info.kind === "internal"
                      ? uncertain("The authority reported an internal tool error.", readId)
                      : result;
                  }
                  return matches(result.structuredContent)
                    ? result
                    : uncertain("The authority returned an invalid tool result.", readId);
                },
              }),
              Effect.raceFirst(Effect.andThen(stopping, Effect.interrupt))
            );
        },
      }),
  });
}
