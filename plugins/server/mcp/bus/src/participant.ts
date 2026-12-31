import { carrierBytes } from "@agent-bus/protocol/carrier";
import type { JoinInput, PublishInput } from "@agent-bus/protocol/commands";
import { MAX_WAIT_SECONDS } from "@agent-bus/protocol/limits";
import {
  type AckInput,
  ATTENTION_BYTES,
  ATTENTION_ITEMS,
  type ReadInput,
} from "@agent-bus/protocol/mailbox";
import { MAX_ENVELOPE_BYTES } from "@agent-bus/protocol/query";
import { defineServerMcpPlugin } from "@habitat-ai/sdk/plugins/server/mcp";
import { Cause, Effect, Option, Schema } from "effect";
import { type McpClient, type McpClientError, McpSchema, McpServer } from "effect/ai";

import {
  acceptsJoin,
  acceptsPublish,
  acceptsRead,
  isOperation,
  participantTool,
  publishGuide,
  readGuide,
  readLimit,
  savedQueries,
  stationJoin,
  stationNames,
} from "./station-scope";
import { stationTools } from "./toolkit";

const isToolError = Schema.is(McpSchema.ToolErrorInfo);
const isProperties = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const strict = <S extends Schema.ConstraintDecoder<unknown>>(schema: S) =>
  Schema.decodeUnknownOption(schema, { onExcessProperty: "error" });
const join = strict(stationTools.bus_join.parametersSchema);
const read = strict(stationTools.bus_read.parametersSchema);
const wait = strict(stationTools.bus_wait.parametersSchema);
const ack = strict(stationTools.bus_ack.parametersSchema);
const attention = strict(stationTools.bus_attention.parametersSchema);
const publish = strict(stationTools.bus_publish.parametersSchema);
const activity = strict(stationTools.bus_activity.parametersSchema);
// The authority's catalogue can gain saved queries before this station upgrades.
const StationQueryInput = Schema.Struct({
  ...stationTools.bus_run_query.parametersSchema.fields,
  name: Schema.NonEmptyString,
});
const query = strict(StationQueryInput);
const joined = strict(stationTools.bus_join.successSchema);
const batch = strict(stationTools.bus_read.successSchema);
const acknowledged = strict(stationTools.bus_ack.successSchema);
const windowResult = strict(stationTools.bus_attention.successSchema);
const isPublication = Schema.is(stationTools.bus_publish.successSchema);
const isActivity = Schema.is(stationTools.bus_activity.successSchema);
const isPage = Schema.is(stationTools.bus_run_query.successSchema);
const isCatalogue = Schema.is(stationTools.bus_queries.successSchema);
const isPeers = Schema.is(stationTools.bus_peers.successSchema);

function matchesJoin(value: unknown, input: typeof JoinInput.Type) {
  const result = joined(value);
  return (
    Option.isSome(result) &&
    result.value.address === input.address &&
    (input.runtime === "claude" || result.value.hooked === undefined) &&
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
  if (!receipt || receipt.readId !== input.readId || receipt.through <= receipt.from) return false;
  // A recorded key replays a committed batch even if this call requested a peek.
  if (!input.peek || receipt.replayed)
    return receipt.basis === undefined && receipt.served === undefined;
  return (
    receipt.basis !== undefined &&
    receipt.basis.t >= receipt.through &&
    receipt.served?.count === messages.length &&
    receipt.served.digest ===
      new Bun.CryptoHasher("sha256")
        .update(JSON.stringify(messages.map(({ id }) => id)))
        .digest("hex")
  );
}

function matchesAck(value: unknown, input: typeof AckInput.Type) {
  const result = acknowledged(value);
  if (Option.isNone(result)) return false;
  const { receipt, nextReadId } = result.value;
  return (
    receipt.readId === input.receipt.readId &&
    receipt.from === input.receipt.from &&
    receipt.through === input.receipt.through &&
    nextReadId !== receipt.readId &&
    receipt.basis === undefined &&
    receipt.served === undefined
  );
}

function matchesAttention(value: unknown, before?: string) {
  const result = windowResult(value);
  if (Option.isNone(result)) return false;
  const { items, nextBefore } = result.value;
  return (
    items.length <= ATTENTION_ITEMS &&
    (nextBefore === undefined || nextBefore === items.at(-1)?.message.id) &&
    items.every(({ message }) => message.id !== before) &&
    carrierBytes(result.value) <= ATTENTION_BYTES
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
  readonly effective?: Record<string, unknown>;
  readonly matches: (value: unknown, content: McpSchema.CallToolResult["content"]) => boolean;
  readonly recovery?: string;
}

// These operations have no local policy or recovery key. Reject extra fields in
// either direction, including private data outside the public result schema.
function passthrough(
  tool:
    | typeof stationTools.bus_owned_addresses
    | typeof stationTools.bus_history
    | typeof stationTools.bus_wake
    | typeof stationTools.bus_orient
) {
  const input = strict(tool.parametersSchema);
  const output = strict(tool.successSchema);
  const matches: Check["matches"] = (value, content) =>
    Option.isSome(output(value)) &&
    content.length === 1 &&
    content[0]?.type === "text" &&
    content[0].text === JSON.stringify(value);
  return (args: Record<string, unknown>): Check | string =>
    Option.isSome(input(args)) ? { matches } : `Invalid ${tool.name} arguments.`;
}

const wake = passthrough(stationTools.bus_wake);
const orient = passthrough(stationTools.bus_orient);
const ownedAddresses = passthrough(stationTools.bus_owned_addresses);
const history = passthrough(stationTools.bus_history);

const retry = (operation: string) =>
  `The outcome is uncertain. Retry only the identical call with the same operation ${operation}.`;

// Correlate a response with its request without running a local Bus handler.
function check(name: string, args: Record<string, unknown>): Check | string {
  switch (name) {
    case "bus_join": {
      const input = join(args);
      if (Option.isNone(input) || !acceptsJoin(input.value)) return stationJoin;
      return {
        matches: (value) => matchesJoin(value, input.value),
        recovery:
          "The join outcome is uncertain. Ask the operator to check whether this session holds the address before joining again.",
      };
    }
    case "bus_wake":
      return wake(args);
    case "bus_read":
    case "bus_wait": {
      const input: Option.Option<typeof ReadInput.Type> =
        name === "bus_wait" ? wait(args) : read(args);
      if (Option.isNone(input)) return readGuide;
      const effective = {
        ...input.value,
        readId: input.value.readId ?? Bun.randomUUIDv7(),
        maxResultBytes: input.value.maxResultBytes ?? readLimit,
      };
      if (!acceptsRead(effective)) return readGuide;
      return {
        effective,
        matches: (value) => matchesRead(value, effective),
        recovery: `The outcome is uncertain. In the same run of joins, repeat ${name} unchanged with readId ${effective.readId} and maxResultBytes ${effective.maxResultBytes}.`,
      };
    }
    case "bus_ack": {
      const input = ack(args);
      if (
        Option.isNone(input) ||
        input.value.receipt.replayed ||
        input.value.receipt.through <= input.value.receipt.from
      )
        return "Pass the unchanged receipt from a fresh peek.";
      return {
        matches: (value) => matchesAck(value, input.value),
        recovery: "The acknowledgement is uncertain. Repeat bus_ack with the same peek receipt.",
      };
    }
    case "bus_attention": {
      const input = attention(args);
      return Option.isNone(input)
        ? "Invalid attention arguments."
        : { matches: (value) => matchesAttention(value, input.value.before) };
    }
    case "bus_publish": {
      const input = publish(args);
      if (Option.isNone(input)) return publishGuide;
      const effective = { ...input.value, operation: input.value.operation ?? Bun.randomUUIDv7() };
      if (!acceptsPublish(effective)) return publishGuide;
      return {
        effective,
        matches: (value) => matchesPublish(value, effective),
        recovery: retry(effective.operation),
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
    case "bus_owned_addresses":
      return ownedAddresses(args);
    case "bus_history":
      return history(args);
    case "bus_orient":
      return orient(args);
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

function hasInbox(tool: McpSchema.Tool | undefined) {
  const schema = tool?.inputSchema;
  const output = tool?.outputSchema?.properties;
  const allowance = schema?.properties?.maxResultBytes;
  return (
    schema?.required?.includes("readId") &&
    schema.required.includes("maxResultBytes") &&
    schema.properties?.readId &&
    schema.properties.peek &&
    isProperties(allowance) &&
    allowance.maximum === readLimit &&
    isProperties(output) &&
    output.receipt &&
    output.nextReadId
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
  const ackOutput = catalogue.get("bus_ack")?.outputSchema?.properties;
  if (
    !member ||
    tools.length !== stationNames.size ||
    catalogue.size !== tools.length ||
    tools.some((tool) => !tool.outputSchema) ||
    !hasOperation(catalogue.get("bus_publish"), "id", "ts") ||
    !hasOperation(catalogue.get("bus_activity"), "operation", "status", "cut") ||
    !hasInbox(catalogue.get("bus_read")) ||
    !hasInbox(catalogue.get("bus_wait")) ||
    !isProperties(ackOutput) ||
    !ackOutput.receipt ||
    !ackOutput.nextReadId ||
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
        list: Effect.succeed(tools.map(participantTool)),
        call: (name, args) => {
          const tool = catalogue.get(name);
          if (!tool) return Effect.fail(new Cause.NoSuchElementError());
          const request = check(name, args);
          if (typeof request === "string")
            return Effect.fail(new McpSchema.InvalidParams({ message: request }));
          const timeout =
            name === "bus_wait" || name === "bus_wake" ? (MAX_WAIT_SECONDS + 5) * 1000 : 30_000;
          return client.callTool({ tool, arguments: request.effective ?? args }, { timeout }).pipe(
            Effect.match({
              onFailure: (error) => failure(error, request),
              onSuccess: (result) => {
                if (result.isError) {
                  // A handler can fail internally after committing the operation.
                  const info = result._meta?.[McpSchema.TOOL_ERROR_META_KEY];
                  if (!isToolError(info) || info.kind === "internal")
                    return uncertain("The authority reported an internal tool error.", request);
                  // A declared ledger failure may also follow an attempted commit.
                  // Preserve the authority's explanation and the exact retry inputs.
                  const effective = request.effective;
                  const details =
                    info.kind === "failure" && info.tag === "LedgerError" && effective
                      ? effective.operation !== undefined
                        ? `Station operation ${effective.operation}.`
                        : `Station readId ${effective.readId} and maxResultBytes ${effective.maxResultBytes}.`
                      : undefined;
                  return new McpSchema.CallToolResult({
                    isError: true,
                    content: details
                      ? [...result.content, { type: "text", text: details }]
                      : result.content,
                    _meta: result._meta,
                  });
                }
                return request.matches(result.structuredContent, result.content)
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
