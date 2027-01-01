import type { JoinInput, PublishInput } from "@agent-bus/protocol/commands";
import { MIN_READ_RESULT_BYTES, type ReadInput } from "@agent-bus/protocol/mailbox";
import { OperationId } from "@agent-bus/protocol/orientation";
import { Schema } from "effect";
import { McpSchema, type McpServer } from "effect/ai";
import { stationTools } from "./toolkit";

export const stationNames: ReadonlySet<string> = new Set(Object.keys(stationTools));

export const savedQueries =
  "Use bus_queries to discover saved queries and bus_run_query to page through them. Raw SPARQL is available only to resident clients.";

// The carrier includes both result channels. Reserve the rest of the 8 MiB
// transport budget for framing so a committed read can always be replayed.
export const readLimit = 4 * 1024 * 1024;
const nonCodexRuntimes: ReadonlyArray<typeof JoinInput.Type.runtime> = ["other", "human", "claude"];
const stationRuntime = (codex: boolean) =>
  `Use your session, absolute cwd and runtime (${codex ? "other, human, claude or codex" : "other, human or claude"}). Claude Code uses the Agent Bus plugin hook for wake. Other and human sessions read manually. Set orient to true for current guidance.` +
  (codex
    ? " For Codex, omit codexThreadId to read manually or set it to your own session for wakes. A recorded route does not confirm a wake."
    : "");
export const stationJoin = (codex: boolean) =>
  `Use bus_join with your own address. ${stationRuntime(codex)}`;
export const readGuide = `For bus_read and bus_wait, maxResultBytes defaults to ${readLimit} (range ${MIN_READ_RESULT_BYTES} to ${readLimit}). The station supplies a missing readId. To recover even if the station reply is lost, pass your last nextReadId as readId before calling. Retry an uncertain call with the same readId and maxResultBytes.`;
export const publishGuide =
  "The station supplies a missing operation. To recover even if the station reply is lost, choose a lowercase UUIDv7 operation before sending. Retry only the identical send with that operation.";

export const stationInstructions = (codex: boolean) =>
  [stationJoin(codex), readGuide, publishGuide, savedQueries].join(" ");

export const acceptsJoin = (input: typeof JoinInput.Type, codex: boolean) =>
  input.runtime === "codex"
    ? codex && (input.codexThreadId === undefined || input.codexThreadId === input.session)
    : nonCodexRuntimes.includes(input.runtime) && input.codexThreadId === undefined;

export const acceptsRead = (input: typeof ReadInput.Type) =>
  input.readId !== undefined &&
  input.maxResultBytes !== undefined &&
  input.maxResultBytes <= readLimit;

export const isOperation = Schema.is(OperationId);
export const acceptsPublish = (input: typeof PublishInput.Type) =>
  isOperation(input.operation) && input.operation === input.operation.toLowerCase();

// Only the station can supply these fields. The private endpoint requires them.
const supplied = (name: string) => {
  switch (name) {
    case "bus_read":
    case "bus_wait":
      return ["readId", "maxResultBytes"];
    case "bus_publish":
      return ["operation"];
    default:
      return [];
  }
};

// Keep the registered Effect tool's schemas, applying only station restrictions.
function describe(tool: McpSchema.Tool, codex: boolean) {
  const { inputSchema } = tool;
  const properties = { ...inputSchema.properties };
  let description = tool.description;
  switch (tool.name) {
    case "bus_join":
    case "bus_takeover":
      if (!codex) {
        delete properties.codexThreadId;
        properties.runtime = { type: "string", enum: nonCodexRuntimes };
      }
      description =
        tool.name === "bus_join"
          ? stationJoin(codex)
          : [stationTools.bus_takeover.description, stationRuntime(codex)].join(" ");
      break;
    case "bus_read":
    case "bus_wait": {
      const allowance = properties.maxResultBytes;
      if (typeof allowance !== "object") throw new Error("Missing read allowance.");
      properties.maxResultBytes = { ...allowance, maximum: readLimit };
      description = [readGuide, description].join(" ");
      break;
    }
    case "bus_publish":
      description = [publishGuide, description].join(" ");
      break;
    case "bus_queries":
      return new McpSchema.Tool({ ...tool, description: savedQueries });
    case "bus_run_query":
      // The station caches descriptors, but the authority's catalogue can change.
      properties.name = {
        type: "string",
        minLength: 1,
        description: "Use bus_queries to find a currently supported saved query name.",
      };
      break;
    default:
      return tool;
  }
  const required = [...new Set([...(inputSchema.required ?? []), ...supplied(tool.name)])];
  return new McpSchema.Tool({
    ...tool,
    description,
    inputSchema: { ...inputSchema, properties, required },
  });
}

export function participantTool(tool: McpSchema.Tool, codex: boolean) {
  if (tool.name === "bus_join" || tool.name === "bus_takeover") return describe(tool, codex);
  const fields = supplied(tool.name);
  if (!fields.length) return tool;
  const required = (tool.inputSchema.required ?? []).filter((key) => !fields.includes(key));
  return new McpSchema.Tool({ ...tool, inputSchema: { ...tool.inputSchema, required } });
}

// Apply only while registering the private authority. Keep the toolkit's
// handlers, strict decoding, failure encoding and visibility middleware.
export const projectStation =
  (codex: boolean) =>
  (server: McpServer.McpServer["Service"]): McpServer.McpServer["Service"] => ({
    ...server,
    addTool: (registration) =>
      server.addTool({ ...registration, tool: describe(registration.tool, codex) }),
  });
