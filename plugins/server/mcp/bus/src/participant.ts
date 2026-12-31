import { carrierBytes } from "@agent-bus/protocol/carrier";
import {
  ActivityInput,
  ActivityResult,
  CurrentJoined,
  JoinInput,
  PublishInput,
  PublishResult,
} from "@agent-bus/protocol/commands";
import { ReadInput, ReadResult } from "@agent-bus/protocol/mailbox";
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
  acceptsPublish,
  acceptsRead,
  isOperation,
  keyedPublish,
  keyedRead,
  manualJoin,
  savedQueries,
  stationNames,
} from "./station-scope";

const isToolError = Schema.is(McpSchema.ToolErrorInfo);
const isProperties = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const strict = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownOption(schema, { onExcessProperty: "error" });
const join = strict(JoinInput);
const read = strict(ReadInput);
const publish = strict(PublishInput);
const activity = strict(ActivityInput);
// The authority's catalogue can gain saved queries before this station upgrades.
const StationQueryInput = Schema.Struct({ ...SavedQueryInput.fields, name: Schema.NonEmptyString });
const query = strict(StationQueryInput);
const orient = strict(OrientRequest);
const joined = strict(CurrentJoined);
const batch = strict(ReadResult);
const isPublication = Schema.is(PublishResult);
const isActivity = Schema.is(ActivityResult);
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

function matchesPage(value: unknown, input: typeof StationQueryInput.Type) {
  return (
    isPage(value) &&
    value.name === input.name &&
    (input.ledger === undefined || input.ledger === value.ledger) &&
    (input.t === undefined || input.t === value.t) &&
    Buffer.byteLength(JSON.stringify(value)) <= (input.maxPageBytes ?? MAX_ENVELOPE_BYTES)
  );
}

function matchesPublish(value: unknown, input: typeof PublishInput.Type) {
  if (!isPublication(value)) return false;
  if (value.status === "NOT_SENT")
    return (
      input.pierce === "all" &&
      value.digest !== undefined &&
      value.bypass !== undefined &&
      value.id === undefined &&
      value.ts === undefined &&
      value.replayed === undefined &&
      value.wake === undefined
    );
  return (
    value.id === input.operation &&
    !!value.ts &&
    value.digest === undefined &&
    value.bypass === undefined
  );
}

function matchesActivity(value: unknown, operation: string) {
  if (!isActivity(value) || value.operation !== operation.toLowerCase()) return false;
  // The receipt describes its own commit. Later activity can already differ.
  if (value.status === "APPLIED")
    return (
      value.cut !== undefined &&
      value.activity !== undefined &&
      value.mutes !== undefined &&
      value.reason === undefined
    );
  if (
    value.activity !== undefined ||
    value.mutes !== undefined ||
    value.activeSince !== undefined ||
    value.activityReason !== undefined
  )
    return false;
  return value.status === "CONFLICT"
    ? value.cut !== undefined && value.reason !== undefined
    : value.cut === undefined && value.reason === undefined;
}

interface Check {
  readonly matches: (value: unknown) => boolean;
  readonly recovery?: string;
}

const retry = (operation: string) =>
  `The outcome is uncertain. Retry only the identical call with the same operation ${operation}.`;

// Correlate a response with its request without running a local Bus handler.
function check(name: string, args: Record<string, unknown>): Check | string {
  switch (name) {
    case "bus_join": {
      const input = join(args);
      if (Option.isNone(input) || !acceptsJoin(input.value)) return manualJoin;
      return {
        matches: (value) => matchesJoin(value, input.value),
        recovery:
          "The join outcome is uncertain. Ask the operator to check whether this session holds the address before joining again.",
      };
    }
    case "bus_read": {
      const input = read(args);
      if (Option.isNone(input) || !acceptsRead(input.value)) return keyedRead;
      return {
        matches: (value) => matchesRead(value, input.value),
        recovery: `The read outcome is uncertain. In the same run of joins, repeat the same read with readId ${input.value.readId} and the same allowance.`,
      };
    }
    case "bus_publish": {
      const input = publish(args);
      if (Option.isNone(input) || !acceptsPublish(input.value)) return keyedPublish;
      return {
        matches: (value) => matchesPublish(value, input.value),
        recovery: retry(input.value.operation),
      };
    }
    case "bus_activity": {
      const input = activity(args);
      if (Option.isNone(input) || !isOperation(input.value.operation))
        return "Supply an activity change and a UUIDv7 operation.";
      const { operation } = input.value;
      return { matches: (value) => matchesActivity(value, operation), recovery: retry(operation) };
    }
    case "bus_run_query": {
      const input = query(args);
      return Option.isNone(input)
        ? savedQueries
        : { matches: (value) => matchesPage(value, input.value) };
    }
    case "bus_orient":
      return Option.isNone(orient(args))
        ? "Invalid orientation arguments."
        : { matches: isOrientation };
    case "bus_queries":
    case "bus_peers":
      return Object.keys(args).length > 0
        ? "This tool takes no arguments."
        : { matches: name === "bus_queries" ? isCatalogue : isPeers };
    default:
      return "Unsupported station tool.";
  }
}

// The SDK validates structuredContent against the success schema even on
// errors. Keep local failures text-only and never expose transport diagnostics.
const refusal = (text: string, kind: "internal" | "invalidInput" = "internal") =>
  new McpSchema.CallToolResult({
    isError: true,
    _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind } },
    content: [{ type: "text", text }],
  });

const uncertain = (category: string, request: Check) =>
  refusal(request.recovery ? `${category} ${request.recovery}` : category);

function failure({ reason }: McpClientError.McpClientError, request: Check) {
  if (
    reason._tag === "ProtocolError" ||
    (reason._tag === "HttpError" && reason.code !== undefined)
  ) {
    if (reason.code === -32602)
      return refusal("The authority rejected the tool arguments.", "invalidInput");
    return uncertain("The station received an MCP protocol error.", request);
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
    return uncertain("The authority returned an HTTP error.", request);
  }
  if (reason._tag === "TimeoutError") return uncertain("The station request timed out.", request);
  if (reason._tag === "TransportError")
    return uncertain("The station lost contact with the authority.", request);
  return uncertain("The station could not confirm the authority response.", request);
}

function hasOperation(tool: McpSchema.Tool | undefined, ...fields: string[]) {
  const key = tool?.inputSchema.properties?.operation;
  const output = tool?.outputSchema?.properties;
  return (
    tool?.inputSchema.required?.includes("operation") &&
    isProperties(key) &&
    key.type === "string" &&
    isProperties(output) &&
    fields.every((field) => output[field])
  );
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
    !hasOperation(catalogue.get("bus_publish"), "id", "ts") ||
    !hasOperation(catalogue.get("bus_activity"), "operation", "status", "cut") ||
    !inbox.inputSchema.required?.includes("readId") ||
    !inbox.inputSchema.required.includes("maxResultBytes") ||
    !inbox.inputSchema.properties?.readId ||
    !inbox.inputSchema.properties.maxResultBytes ||
    !isProperties(inbox.outputSchema?.properties) ||
    !inbox.outputSchema.properties.receipt ||
    !inbox.outputSchema.properties.nextReadId ||
    !isProperties(member.outputSchema?.properties) ||
    !member.outputSchema.properties.nextReadId
  )
    throw new Error("Expected station tools with keyed reads, publication and activity.");
  return defineServerMcpPlugin({
    capability: "bus",
    services: {},
    register: () =>
      McpServer.toolSource({
        owns: (name) => catalogue.has(name),
        list: Effect.succeed(tools),
        call: (name, args) => {
          const tool = catalogue.get(name);
          if (!tool) return Effect.fail(new Cause.NoSuchElementError());
          const request = check(name, args);
          if (typeof request === "string")
            return Effect.fail(new McpSchema.InvalidParams({ message: request }));
          return client.callTool({ tool, arguments: args }, { timeout: "30 seconds" }).pipe(
            Effect.match({
              onFailure: (error) => failure(error, request),
              onSuccess: (result) => {
                if (result.isError) {
                  // A handler can fail internally after committing the operation.
                  const info = result._meta?.[McpSchema.TOOL_ERROR_META_KEY];
                  return isToolError(info) && info.kind === "internal"
                    ? uncertain("The authority reported an internal tool error.", request)
                    : new McpSchema.CallToolResult({
                        isError: true,
                        content: result.content,
                        _meta: result._meta,
                      });
                }
                return request.matches(result.structuredContent)
                  ? result
                  : uncertain("The authority returned an invalid tool result.", request);
              },
            }),
            Effect.raceFirst(Effect.andThen(stopping, Effect.interrupt))
          );
        },
      }),
  });
}
