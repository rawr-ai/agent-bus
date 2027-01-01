import { BUILD } from "@agent-bus/protocol/version";
import { providerSelection } from "@habitat-ai/sdk/runtime/profiles";
import {
  defineOpenTelemetryNodeRuntimeProvider,
  type OpenTelemetryNodeConfig,
} from "@habitat-ai/sdk/telemetry";

export interface TraceDestination {
  readonly port?: unknown;
  readonly host?: unknown;
}

export const telemetryProvider = () =>
  providerSelection({
    provider: defineOpenTelemetryNodeRuntimeProvider({
      releaseDeadline: () => ({ deadlineMonotonicMilliseconds: performance.now() + 1500 }),
    }),
    config: { kind: "runtime.config", key: "telemetry" },
  });

// Placement comes only from this installation, never the OS or a caller.
// Enable the same bounded native signals in whichever role owns this home.
export function telemetry(
  processRole: "writer" | "station",
  { port, host }: TraceDestination,
  names: readonly string[],
  values: Readonly<Record<string, readonly string[]>>
): OpenTelemetryNodeConfig {
  const processIdentity = {
    serviceName: "agent-bus",
    serviceVersion: BUILD,
    processRole,
    processInstanceId: crypto.randomUUID(),
  };
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    if (port !== undefined) console.warn("Invalid writerTracePort. Tracing is disabled.");
    return { enabled: false, processIdentity };
  }
  const placed = host === "mini" || host === "pro";
  const allowed = {
    "codex.queue.refusal": ["archived", "no_rollout"],
    "codex.resume.refusal": ["active_writer"],
    "codex.status.action": ["add", "start", "resume"],
    "codex.status.outcome": ["ok", "timeout", "interrupted", "error"],
    ...values,
  };
  return {
    enabled: true,
    processIdentity,
    traces: { url: `http://127.0.0.1:${port}/v1/traces`, headers: {}, timeoutMilliseconds: 500 },
    logs: { url: `http://127.0.0.1:${port}/v1/logs`, headers: {}, timeoutMilliseconds: 500 },
    constructionCleanupTimeoutMilliseconds: 500,
    defaultAttributes: placed ? { "host.name": host } : {},
    exportedAttributePaths: [...(placed ? ["host.name"] : []), ...Object.keys(allowed)],
    exportedAttributeValues: allowed,
    exportedNames: [
      "Codex.listPages",
      "Codex.resident",
      "Codex.resume",
      "Codex.status",
      "Codex.status.spawn",
      "Codex.status.spawned",
      "Codex.status.stdout",
      "Codex.status.stdoutEnd",
      "Codex.status.stderrEnd",
      "Codex.status.exit",
      "Codex.status.release",
      "Codex.status.released",
      ...names,
    ],
  };
}
