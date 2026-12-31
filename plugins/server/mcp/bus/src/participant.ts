import { carrierBytes } from "@agent-bus/protocol/carrier";
import { CurrentJoined, JoinInput } from "@agent-bus/protocol/commands";
import { MIN_READ_RESULT_BYTES, ReadInput, ReadResult } from "@agent-bus/protocol/mailbox";
import { OrientationResult, OrientRequest } from "@agent-bus/protocol/orientation";
import {
  CatalogueResult,
  MAX_ENVELOPE_BYTES,
  Peers,
  QueryEnvelope,
  SavedQueryInput,
} from "@agent-bus/protocol/query";
import { defineServerMcpPlugin } from "@habitat-ai/sdk/plugins/server/mcp";
import { Cause, Effect, Option, Schema } from "effect";
import { type McpClient, type McpClientError, McpSchema, McpServer } from "effect/ai";

import {
  acceptsJoin,
  acceptsRead,
  keyedRead,
  manualJoin,
  readLimit,
  savedQueries,
  stationNames,
} from "./station-scope";

const isToolError = Schema.is(McpSchema.ToolErrorInfo);
const isProperties = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const join = Schema.decodeUnknownOption(JoinInput, { onExcessProperty: "error" });
const read = Schema.decodeUnknownOption(ReadInput, { onExcessProperty: "error" });
const joined = Schema.decodeUnknownOption(CurrentJoined, { onExcessProperty: "error" });
const batch = Schema.decodeUnknownOption(ReadResult, { onExcessProperty: "error" });

const query = Schema.decodeUnknownOption(SavedQueryInput, { onExcessProperty: "error" });
const orient = Schema.decodeUnknownOption(OrientRequest, { onExcessProperty: "error" });
const isPage = Schema.is(QueryEnvelope);
const isCatalogue = Schema.is(CatalogueResult);
const isPeers = Schema.is(Peers);
const isOrientation = Schema.is(OrientationResult);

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

function matchesPage(value: unknown, input: typeof SavedQueryInput.Type) {
  return (
    isPage(value) &&
    value.name === input.name &&
    (input.ledger === undefined || input.ledger === value.ledger) &&
    (input.t === undefined || input.t === value.t) &&
    Buffer.byteLength(JSON.stringify(value)) <= (input.maxPageBytes ?? MAX_ENVELOPE_BYTES)
  );
}

// The SDK validates structuredContent against the success schema even on
// errors. Keep local failures text-only and never expose transport diagnostics.
const refusal = (text: string, kind: "internal" | "invalidInput" = "internal") =>
  new McpSchema.CallToolResult({
    isError: true,
    _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind } },
    content: [{ type: "text", text }],
  });

function uncertain(category: string, name: string, readId?: string) {
  if (name !== "bus_join" && name !== "bus_read") return refusal(category);
  return refusal(
    readId
      ? `${category} The read outcome is uncertain. In the same run of joins, repeat the same read with readId ${readId} and the same allowance.`
      : `${category} The join outcome is uncertain. Ask the operator to check whether this session holds the address before joining again.`
  );
}

function failure({ reason }: McpClientError.McpClientError, name: string, readId?: string) {
  if (
    reason._tag === "ProtocolError" ||
    (reason._tag === "HttpError" && reason.code !== undefined)
  ) {
    if (reason.code === -32602)
      return refusal("The authority rejected the tool arguments.", "invalidInput");
    return uncertain("The station received an MCP protocol error.", name, readId);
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
    return uncertain("The authority returned an HTTP error.", name, readId);
  }
  if (reason._tag === "TimeoutError")
    return uncertain("The station request timed out.", name, readId);
  if (reason._tag === "TransportError")
    return uncertain("The station lost contact with the authority.", name, readId);
  return uncertain("The station could not confirm the authority response.", name, readId);
}

// Keep the authority's result schemas and restrict discovery to usable inputs.
function describe(tool: McpSchema.Tool) {
  const { inputSchema } = tool;
  const properties = { ...inputSchema.properties };
  switch (tool.name) {
    case "bus_join":
      delete properties.codexThreadId;
      properties.runtime = { type: "string", enum: ["other", "human"] };
      return new McpSchema.Tool({
        ...tool,
        description: manualJoin,
        inputSchema: { ...inputSchema, properties },
      });
    case "bus_read": {
      delete properties.peek;
      properties.maxResultBytes = {
        type: "integer",
        minimum: MIN_READ_RESULT_BYTES,
        maximum: readLimit,
        description: "UTF-8 JSON byte allowance for both result channels and the receipt.",
      };
      const required = [...new Set([...(inputSchema.required ?? []), "readId", "maxResultBytes"])];
      return new McpSchema.Tool({
        ...tool,
        description: keyedRead,
        inputSchema: { ...inputSchema, properties, required },
      });
    }
    case "bus_queries":
      return new McpSchema.Tool({ ...tool, description: savedQueries });
    default:
      return tool;
  }
}

// The authority supplies the descriptors and both result channels. This
// station has no local Bus handlers, writer clients or installation services.
export function participantMcp(
  client: McpClient.McpClient,
  authorityTools: ReadonlyArray<McpSchema.Tool>,
  stopping: Effect.Effect<void>
) {
  // Filter before indexing so extra descriptors cannot be listed or called.
  const tools = authorityTools.filter((tool) => stationNames.has(tool.name));
  const catalogue = new Map(tools.map((tool) => [tool.name, tool]));
  const member = catalogue.get("bus_join");
  const inbox = catalogue.get("bus_read");
  if (
    !member ||
    !inbox ||
    tools.length !== stationNames.size ||
    catalogue.size !== tools.length ||
    tools.some((tool) => !tool.outputSchema) ||
    !inbox.inputSchema.properties?.readId ||
    !inbox.inputSchema.properties.maxResultBytes ||
    !isProperties(inbox.outputSchema?.properties) ||
    !inbox.outputSchema.properties.receipt ||
    !inbox.outputSchema.properties.nextReadId ||
    !isProperties(member.outputSchema?.properties) ||
    !member.outputSchema.properties.nextReadId
  )
    throw new Error(
      "Expected the station tool set with recoverable bus_read at the station endpoint."
    );
  return defineServerMcpPlugin({
    capability: "bus",
    services: {},
    register: () =>
      McpServer.toolSource({
        owns: (name) => catalogue.has(name),
        list: Effect.succeed(tools.map(describe)),
        call: (name, args) => {
          const tool = catalogue.get(name);
          if (!tool) return Effect.fail(new Cause.NoSuchElementError());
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
          } else if (name === "bus_run_query") {
            const decoded = query(args);
            if (Option.isNone(decoded))
              return Effect.fail(new McpSchema.InvalidParams({ message: savedQueries }));
            matches = (value) => matchesPage(value, decoded.value);
          } else if (name === "bus_orient") {
            if (Option.isNone(orient(args)))
              return Effect.fail(
                new McpSchema.InvalidParams({ message: "Invalid orientation arguments." })
              );
            matches = isOrientation;
          } else if (name === "bus_queries" || name === "bus_peers") {
            if (Object.keys(args).length > 0)
              return Effect.fail(
                new McpSchema.InvalidParams({ message: "This tool takes no arguments." })
              );
            matches = name === "bus_queries" ? isCatalogue : isPeers;
          } else return Effect.fail(new Cause.NoSuchElementError());
          return client.callTool({ tool, arguments: args }, { timeout: "30 seconds" }).pipe(
            Effect.match({
              onFailure: (error) => failure(error, name, readId),
              onSuccess: (result) => {
                if (result.isError) {
                  // A handler can fail internally after committing the operation.
                  const info = result._meta?.[McpSchema.TOOL_ERROR_META_KEY];
                  return isToolError(info) && info.kind === "internal"
                    ? uncertain("The authority reported an internal tool error.", name, readId)
                    : new McpSchema.CallToolResult({
                        isError: true,
                        content: result.content,
                        _meta: result._meta,
                      });
                }
                return matches(result.structuredContent)
                  ? result
                  : uncertain("The authority returned an invalid tool result.", name, readId);
              },
            }),
            Effect.raceFirst(Effect.andThen(stopping, Effect.interrupt))
          );
        },
      }),
  });
}
