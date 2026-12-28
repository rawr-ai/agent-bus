import { MAX_WAIT_SECONDS } from "@agent-bus/protocol/limits";
import { MIN_READ_RESULT_BYTES } from "@agent-bus/protocol/mailbox";
import { supportsWorkReferences } from "@agent-bus/protocol/messages";
import { writerMcpPath } from "@agent-bus/protocol/version";
import { MAX_WAKE_OBSERVATION_BYTES } from "@agent-bus/protocol/wake";
import { Effect, Layer, ManagedRuntime } from "effect";
import { McpClient, McpProtocol } from "effect/ai";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  BeforeDispatch,
  type Exchange,
  HOSTED_READ_BYTES,
  VersionMismatch,
} from "../../contract.ts";
import { wakePort } from "./wake.ts";

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const compactMessageSchema = (name: string, output: unknown) => {
  if (!object(output) || !object(output.properties)) return undefined;
  const attention = name === "bus_attention";
  const list = output.properties[attention ? "items" : "messages"];
  if (!object(list) || !object(list.items)) return undefined;
  if (!attention) return list.items;
  return object(list.items.properties) ? list.items.properties.message : undefined;
};

const wakeCapability = (tool: {
  readonly name: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: unknown;
}) => {
  const input = tool.inputSchema;
  const output = tool.outputSchema;
  const annotations = tool.annotations;
  if (!object(input) || !object(input.properties) || !object(output) || !object(annotations))
    return false;
  const required = output.required;
  if (
    annotations.readOnlyHint !== true ||
    annotations.destructiveHint !== false ||
    annotations.openWorldHint !== false ||
    !Array.isArray(required) ||
    !["binding", "observationCut"].every((name) => required.includes(name))
  )
    return false;
  if (tool.name === "bus_check_wake_binding")
    return Array.isArray(input.required) && input.required.includes("expectedBinding");
  const budget = input.properties.maxResultBytes;
  const timeout = input.properties.timeoutSeconds;
  return (
    "expectedBinding" in input.properties &&
    "previousCoverage" in input.properties &&
    object(output.properties) &&
    "latestEligibleAt" in output.properties &&
    object(budget) &&
    budget.type === "integer" &&
    budget.maximum === MAX_WAKE_OBSERVATION_BYTES &&
    object(timeout) &&
    timeout.maximum === MAX_WAIT_SECONDS &&
    ["ready", "news"].every((name) => required.includes(name))
  );
};

/** Whether a Bus descriptor carries keyed reads, peek and bus_ack, which an older Bus lacks. */
const keyedReads = (
  tools: ReadonlyArray<{ readonly name: string; readonly inputSchema: unknown }>
) => {
  const declares = (name: string, keys: ReadonlyArray<string>) => {
    const schema = tools.find((tool) => tool.name === name)?.inputSchema;
    const properties = object(schema) ? schema.properties : undefined;
    return object(properties) && keys.every((key) => object(properties[key]));
  };
  return (
    declares("bus_read", ["readId", "peek"]) &&
    declares("bus_wait", ["readId"]) &&
    declares("bus_ack", ["receipt"])
  );
};

type Preflight = "version_mismatch" | "unavailable";
const PREFLIGHT_RECORDS = 8;
const versionLabel = (value: unknown) =>
  typeof value !== "string"
    ? "absent"
    : /^[A-Za-z0-9._+-]{1,64}$/.test(value)
      ? value
      : "unrecognized";

/**
 * Operator lines for pre-dispatch refusals, never caller identity, arguments, tool names, URLs
 * or upstream error text. Each reason has its own budget, so one cannot hide the other. A
 * mismatch is reported once per expected/observed pair until a match re-arms it; an
 * unavailable tool once until that tool dispatches again. A failing writer is inert.
 */
const preflightDiagnostics = (writer: (line: string) => void) => {
  const written: Record<Preflight, number> = { version_mismatch: 0, unavailable: 0 };
  let reportedVersion: string | undefined;
  const unavailableTools = new Set<string>();
  const write = (reason: Preflight, record: Record<string, string>) => {
    if (written[reason] > PREFLIGHT_RECORDS) return;
    written[reason]++;
    try {
      writer(
        "[agent-bus] hosted-peer-preflight " +
          JSON.stringify(
            written[reason] > PREFLIGHT_RECORDS
              ? { type: "exhausted", reason }
              : { ...record, timestamp: new Date().toISOString() }
          )
      );
    } catch {
      // Diagnostics never change the call's outcome.
    }
  };
  return {
    mismatch: (expected: string, observed: unknown) => {
      const label = `${versionLabel(expected)}:${versionLabel(observed)}`;
      if (label === reportedVersion) return;
      reportedVersion = label;
      write("version_mismatch", {
        reason: "version_mismatch",
        expected: versionLabel(expected),
        observed: versionLabel(observed),
      });
    },
    matched: () => {
      reportedVersion = undefined;
    },
    unavailable: (tool: string) => {
      if (unavailableTools.has(tool)) return;
      unavailableTools.add(tool);
      write("unavailable", { reason: "unavailable" });
    },
    dispatched: (tool: string) => {
      unavailableTools.delete(tool);
    },
  };
};

/** Fresh loopback transport per call; discovery checks version before every exchange. */
export const busPeer = async (options: {
  readonly busPort: number;
  readonly expectedBusVersion: string | (() => string);
  readonly diagnostics?: (line: string) => void;
}) => {
  if (
    !Number.isInteger(options.busPort) ||
    options.busPort < 1 ||
    options.busPort > 65535 ||
    !options.expectedBusVersion
  )
    throw new Error("Invalid Bus connection.");
  const runtime = ManagedRuntime.make(FetchHttpClient.layer);
  const origin = `http://127.0.0.1:${options.busPort}`;
  const layer = McpClient.layerHttp({
    name: "agent-bus-hosted-peer",
    version: "1.0.0",
    url: `${origin}/mcp`,
    protocol: McpProtocol.v2026_07_28,
    timeout: "5 seconds",
    maxMessageBytes: 8 * 1024 * 1024,
  });
  const preflight = preflightDiagnostics(options.diagnostics ?? ((line) => console.error(line)));
  const binding = options.expectedBusVersion;
  const version =
    typeof binding === "string"
      ? Effect.succeed(binding)
      : Effect.try({ try: binding, catch: () => new BeforeDispatch() });
  const exchange: Exchange = (name, args, signal, requirement) => {
    let dispatched = false;
    let mismatch: string | undefined;
    let observed: unknown;
    // Discovery uses the ordinary endpoint. Pin every subsequent request in this exchange.
    let target = `${origin}/mcp`;
    const routed = Layer.updateService(
      layer,
      HttpClient.HttpClient,
      HttpClient.mapRequest((request) => HttpClientRequest.setUrl(request, target))
    );
    return runtime
      .runPromise(
        Effect.gen(function* () {
          const client = yield* McpClient.McpClient;
          observed = client.serverInfo?.version;
          const checkVersion = Effect.flatMap(version, (expected) => {
            if (expected && observed === expected) return Effect.succeed(expected);
            mismatch = expected;
            return Effect.fail(new BeforeDispatch());
          });
          target = origin + writerMcpPath(yield* checkVersion);
          preflight.matched();
          const listed = yield* client.listTools();
          const tool = listed.find((candidate) => candidate.name === name);
          if (!tool) return yield* Effect.fail(new Error("Bus tool unavailable."));
          if (
            (name === "bus_publish" && !supportsWorkReferences(tool.inputSchema, args)) ||
            (requirement === "work-references" &&
              !supportsWorkReferences(compactMessageSchema(name, tool.outputSchema), "result"))
          )
            return yield* Effect.fail(new Error("Bus work references unavailable."));
          // An older Bus ignores readId and peek and consumes the mail: refuse before sending.
          if ((name === "bus_ack" || "readId" in args || "peek" in args) && !keyedReads(listed))
            return yield* Effect.fail(new Error("Bus keyed reads unavailable."));
          if (
            (name === "bus_observe_wake" || name === "bus_check_wake_binding") &&
            !wakeCapability(tool)
          )
            return yield* Effect.fail(new Error("Bus wake observation unavailable."));
          if (name === "bus_read" || name === "bus_wait") {
            const properties = tool.inputSchema.properties;
            const budget = object(properties) ? properties.maxResultBytes : undefined;
            if (
              !object(budget) ||
              budget.type !== "integer" ||
              budget.minimum !== MIN_READ_RESULT_BYTES ||
              (budget.maximum !== undefined &&
                (typeof budget.maximum !== "number" || budget.maximum < HOSTED_READ_BYTES))
            )
              return yield* Effect.fail(new Error("Bus read byte admission unavailable."));
          }
          // The operator can replace the binding while tools/list is in flight.
          if (typeof binding === "function") yield* checkVersion;
          dispatched = true;
          return yield* client.callTool({ tool, arguments: args }, { timeout: "60 seconds" });
        }).pipe(
          Effect.provide(routed),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })
        ),
        { signal }
      )
      .then((result) => {
        preflight.dispatched(name);
        const { structuredContent, isError, _meta } = result;
        if (structuredContent !== undefined && !object(structuredContent))
          throw new Error("Invalid Bus result.");
        return {
          content: result.content.map((item) => ({ ...item })),
          ...(structuredContent === undefined ? {} : { structuredContent }),
          ...(isError === undefined ? {} : { isError }),
          ...(_meta === undefined ? {} : { _meta }),
        };
      })
      .catch((error: unknown) => {
        if (dispatched) {
          preflight.dispatched(name);
          throw error;
        }
        // A caller's own cancellation is not an operator fault.
        if (!signal?.aborted) {
          if (mismatch) preflight.mismatch(mismatch, observed);
          else preflight.unavailable(name);
        }
        if (!mismatch) throw new BeforeDispatch();
        throw new VersionMismatch(typeof observed === "string" && observed !== "");
      });
  };
  return { exchange, wake: wakePort(exchange), dispose: () => runtime.dispose() };
};
