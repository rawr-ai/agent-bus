import type { JoinInput, PublishInput } from "@agent-bus/protocol/commands";
import { MIN_READ_RESULT_BYTES, type ReadInput } from "@agent-bus/protocol/mailbox";
import { OperationId } from "@agent-bus/protocol/orientation";
import { Schema } from "effect";
import { McpSchema, type McpServer } from "effect/ai";

export const stationNames: ReadonlySet<string> = new Set([
  "bus_join",
  "bus_read",
  "bus_publish",
  "bus_activity",
  "bus_orient",
  "bus_peers",
  "bus_queries",
  "bus_run_query",
]);

export const savedQueries =
  "Use bus_queries to discover saved queries and bus_run_query to page through them. Raw SPARQL is available only to resident clients.";

// The carrier includes both result channels. Reserve the rest of the 8 MiB
// transport budget for framing so a committed read can always be replayed.
const readLimit = 4 * 1024 * 1024;
export const manualJoin =
  "Use bus_join with your own address and session and runtime other or human. This station has no native wake. Set orient to true for current guidance.";
export const keyedRead = `Use bus_read to mark returned mail read. Pass readId and maxResultBytes from ${MIN_READ_RESULT_BYTES} to ${readLimit}. Use nextReadId from your last join or read. On a lost reply retry with the same readId and allowance. Peek is unavailable. For past mail use the history saved query.`;
export const keyedPublish =
  "Station publication requires a lowercase UUIDv7 operation. If the outcome is uncertain, repeat only the identical send with the same operation.";

export const acceptsJoin = (input: typeof JoinInput.Type) =>
  (input.runtime === "other" || input.runtime === "human") && input.codexThreadId === undefined;

export const acceptsRead = (input: typeof ReadInput.Type) =>
  !!input.readId &&
  !input.peek &&
  input.maxResultBytes !== undefined &&
  input.maxResultBytes <= readLimit;

export const isOperation = Schema.is(OperationId);
export const acceptsPublish = (
  input: typeof PublishInput.Type
): input is typeof PublishInput.Type & { readonly operation: string } =>
  isOperation(input.operation) && input.operation === input.operation.toLowerCase();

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
    case "bus_publish": {
      const required = [...new Set([...(inputSchema.required ?? []), "operation"])];
      properties.operation = { type: "string", description: keyedPublish };
      return new McpSchema.Tool({
        ...tool,
        description: [keyedPublish, tool.description].join(" "),
        inputSchema: { ...inputSchema, properties, required },
      });
    }
    case "bus_queries":
      return new McpSchema.Tool({ ...tool, description: savedQueries });
    case "bus_run_query":
      // The station caches descriptors, but the authority's catalogue can change.
      properties.name = {
        type: "string",
        minLength: 1,
        description: "Use bus_queries to find a currently supported saved query name.",
      };
      return new McpSchema.Tool({ ...tool, inputSchema: { ...inputSchema, properties } });
    default:
      return tool;
  }
}

// Apply only while registering the private authority. Keep the toolkit's
// handlers, strict decoding, failure encoding and visibility middleware.
export const projectStation = (
  server: McpServer.McpServer["Service"]
): McpServer.McpServer["Service"] => ({
  ...server,
  addTool: (registration) => server.addTool({ ...registration, tool: describe(registration.tool) }),
});
