import { Joined, type PublishInput } from "@agent-bus/protocol/commands";
import { type Association, canonicalAssociations } from "@agent-bus/protocol/identity";
import { supportsWorkReferences } from "@agent-bus/protocol/messages";
import { OperationId } from "@agent-bus/protocol/orientation";
import { VERSION } from "@agent-bus/protocol/version";
import { Effect, Schema } from "effect";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { BusCallError, Sent } from "../../contract.ts";

/** The deadline of one CLI call to `serve`. */
export const CALL_TIMEOUT_SECONDS = 30;

const connection = (url: string) =>
  McpClient.layerHttp({
    name: "agent-bus-cli",
    version: VERSION,
    url,
    protocol: McpProtocol.v2026_07_28,
  });

/** Calls one bus tool over a fresh MCP connection, decoding its result. */
export const call =
  (url: string) =>
  <S extends Schema.Top & { readonly DecodingServices: never }>(
    name: string,
    schema: S,
    args: Record<string, unknown>,
    timeoutSeconds: number = CALL_TIMEOUT_SECONDS
  ) =>
    Effect.gen(function* () {
      const client = yield* McpClient.McpClient;
      const tool = (yield* client.listTools()).find((candidate) => candidate.name === name);
      if (tool === undefined) {
        return yield* new BusCallError({ message: `The bus has no ${name} tool.` });
      }
      return yield* client.callTool(
        { tool, schema, arguments: args },
        { timeout: `${timeoutSeconds} seconds` }
      );
    }).pipe(
      Effect.provide(connection(url)),
      Effect.mapError(
        (error): BusCallError =>
          error instanceof BusCallError
            ? error
            : new BusCallError({ message: error.reason.message })
      )
    );

const object = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOperation = Schema.is(OperationId);
const isToolError = Schema.is(McpSchema.ToolErrorInfo);
const definiteRefusal = Schema.is(
  Schema.Literals(["InvalidQuery", "NotJoined", "NotOwner", "PresenceConflict"])
);

function uncertainPublish(operation: string | undefined) {
  const advice = operation
    ? `Check the messages query for ${operation}. Only an authorized holder may retry the identical send with --operation ${operation} if both calls support it. A retry can send a missing message.`
    : "Inspect history. There is no reliable operation ID. Do not resend.";
  return new BusCallError({ message: `The publish outcome is uncertain. ${advice}` });
}

// A different ID may be the only evidence of a committed send on a server
// that ignored operation. Never copy arbitrary reply text into diagnostics.
function conflictingPublish(operation: string, reported: unknown) {
  const evidence = isOperation(reported) ? `message ID ${reported}` : "an invalid message ID";
  return new BusCallError({
    message: `The server reported ${evidence} for operation ${operation}. Inspect history. Do not resend.`,
  });
}

export const publish = (url: string, input: typeof PublishInput.Type) =>
  Effect.gen(function* () {
    const client = yield* McpClient.McpClient;
    const tools = yield* client.listTools();
    const tool = tools.find((candidate) => candidate.name === "bus_publish");
    if (!tool) return yield* new BusCallError({ message: "The bus has no bus_publish tool." });
    if (!supportsWorkReferences(tool.inputSchema, input)) {
      return yield* new BusCallError({
        message:
          "The server does not advertise the requested issue or pull request fields. No publish was sent. Reconnect to an upgraded server.",
      });
    }
    const field = tool.inputSchema.properties?.operation;
    const supported = object(field) && field.type === "string";
    if (input.operation !== undefined && !supported) {
      return yield* new BusCallError({
        message:
          "The server does not advertise operation support. No publish was sent. Inspect history before retrying.",
      });
    }
    const operation = supported ? (input.operation ?? Bun.randomUUIDv7()) : undefined;
    if (
      operation !== undefined &&
      (!isOperation(operation) || operation !== operation.toLowerCase())
    ) {
      return yield* new BusCallError({
        message:
          "operation must be a lowercase UUIDv7, the same for every retry of this send. No publish was sent.",
      });
    }

    // Inspect the structured ID before decoding optional fields. A malformed
    // wake notice must not hide a conflicting ID. Keep our own key on failure.
    const result = yield* client
      .callTool(
        { tool, arguments: operation === undefined ? input : { ...input, operation } },
        { timeout: `${CALL_TIMEOUT_SECONDS} seconds` }
      )
      .pipe(Effect.mapError(() => uncertainPublish(operation)));
    if (result.isError) {
      const info = result._meta?.[McpSchema.TOOL_ERROR_META_KEY];
      if (
        isToolError(info) &&
        (info.kind === "invalidInput" || (info.kind === "failure" && definiteRefusal(info.tag)))
      ) {
        return yield* new BusCallError({
          message: new McpClientError.ToolError({ result }).message,
        });
      }
      return yield* uncertainPublish(operation);
    }

    const { structuredContent } = result;
    if (object(structuredContent)) {
      const { id, status } = structuredContent;
      if (operation !== undefined && id !== undefined && id !== operation)
        return yield* conflictingPublish(operation, id);
      // The CLI never requests a pierce preview, so NOT_SENT cannot confirm a send.
      if (status === "NOT_SENT") return yield* uncertainPublish(operation);
    }
    return yield* Schema.decodeUnknownEffect(Sent)(structuredContent).pipe(
      Effect.mapError(() => uncertainPublish(operation))
    );
  }).pipe(
    Effect.provide(connection(url)),
    Effect.mapError((error) =>
      error instanceof BusCallError
        ? error
        : new BusCallError({
            message: "Could not discover bus_publish. No publish was sent.",
          })
    )
  );

/** Refuse descriptors which do not unambiguously advertise both the input and effective echo. */
export const supportsAssociations = (tool: McpSchema.Tool): boolean => {
  const associationArray = (schema: unknown): boolean => {
    if (!object(schema) || schema.type !== "array" || !object(schema.items)) return false;
    const item = schema.items;
    if (item.type !== "object" || !object(item.properties) || !Array.isArray(item.required)) {
      return false;
    }
    const directory = item.properties.directory;
    const concerns = item.properties.concerns;
    return (
      item.required.includes("directory") &&
      item.required.includes("concerns") &&
      object(directory) &&
      directory.type === "string" &&
      object(concerns) &&
      concerns.type === "array" &&
      object(concerns.items) &&
      concerns.items.type === "string"
    );
  };
  const input = tool.inputSchema;
  const output = tool.outputSchema;
  return (
    object(input.properties) &&
    associationArray(input.properties.associations) &&
    object(output) &&
    object(output.properties) &&
    Array.isArray(output.required) &&
    output.required.includes("associations") &&
    associationArray(output.properties.associations)
  );
};

/** A requested join orientation requires both its input and observable output. */
const supportsOrientation = (tool: McpSchema.Tool): boolean => {
  const input = tool.inputSchema;
  const output = tool.outputSchema;
  if (!object(input.properties) || !object(output) || !object(output.properties)) return false;
  const flag = input.properties.orient;
  const orientation = output.properties.orientation;
  if (
    !object(flag) ||
    flag.type !== "boolean" ||
    !object(orientation) ||
    orientation.type !== "object" ||
    !object(orientation.properties) ||
    !Array.isArray(orientation.required)
  ) {
    return false;
  }
  const status = orientation.properties.status;
  return orientation.required.includes("status") && object(status) && status.type === "string";
};

/** Join on one fresh connection; verify advertised capability before sending associations. */
export const join =
  (url: string) =>
  (
    name: "bus_join" | "bus_takeover",
    args: Record<string, unknown> & { readonly associations?: ReadonlyArray<Association> }
  ) =>
    Effect.gen(function* () {
      const client = yield* McpClient.McpClient;
      const tools = yield* client.listTools();
      const tool = tools.find((candidate) => candidate.name === name);
      if (tool === undefined)
        return yield* new BusCallError({ message: `The bus has no ${name} tool.` });
      const requested = args.associations;
      if (requested !== undefined && !supportsAssociations(tool)) {
        return yield* new BusCallError({
          message:
            "The server does not unambiguously advertise association input and effective output; no join was sent. Reconnect to an upgraded server.",
        });
      }
      if (
        args.orient === true &&
        (!supportsOrientation(tool) || !tools.some((candidate) => candidate.name === "bus_orient"))
      ) {
        return yield* new BusCallError({
          message:
            "The server does not unambiguously advertise join orientation and its read-only retry; no join was sent. Reconnect to an upgraded server.",
        });
      }
      const joined = yield* client
        .callTool(
          { tool, schema: Joined, arguments: args },
          { timeout: `${CALL_TIMEOUT_SECONDS} seconds` }
        )
        .pipe(
          Effect.mapError((error) =>
            error.reason._tag === "ToolError"
              ? new BusCallError({
                  message: `${error.reason.message}\nIf the server reported a storage failure, the join may have committed; inspect it read-only rather than automatically rejoining.`,
                })
              : new BusCallError({
                  message:
                    "The join outcome is uncertain and may have committed. Inspect it read-only; do not automatically rejoin.",
                })
          )
        );
      if (
        requested !== undefined &&
        (joined.associations === undefined ||
          JSON.stringify(canonicalAssociations(joined.associations)) !==
            JSON.stringify(canonicalAssociations(requested)))
      ) {
        return yield* new BusCallError({
          message: `Joined as ${joined.address}, but the effective associations were absent or mismatched. Inspect them read-only; do not automatically rejoin.`,
        });
      }
      if (args.orient === true && joined.orientation === undefined) {
        return yield* new BusCallError({
          message: `Joined as ${joined.address}, but orientation was absent. Retry the read only; do not automatically rejoin.`,
        });
      }
      return joined;
    }).pipe(
      Effect.provide(connection(url)),
      Effect.mapError(
        (error): BusCallError =>
          error instanceof BusCallError
            ? error
            : new BusCallError({ message: error.reason.message })
      )
    );
