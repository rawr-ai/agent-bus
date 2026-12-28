import { BUILD } from "@agent-bus/protocol/version";
import { deadlineStages, tracedMailboxRequests } from "@agent-bus/store/observation";
import type { OpenTelemetryNodeConfig } from "@habitat-ai/sdk/telemetry";

export interface WriterTrace {
  readonly port?: unknown;
  readonly host?: unknown;
}

// Only the local writer selects an OTLP port and placement. Never infer a
// label from the OS hostname or accept one from a caller.
export function writerTelemetry({ port, host }: WriterTrace = {}): OpenTelemetryNodeConfig {
  const processIdentity = {
    serviceName: "agent-bus",
    serviceVersion: BUILD,
    processRole: "writer",
    processInstanceId: crypto.randomUUID(),
  };
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    if (port !== undefined) console.warn("Invalid writerTracePort. Writer tracing is disabled.");
    return { enabled: false, processIdentity };
  }
  const placed = host === "mini" || host === "pro";
  return {
    enabled: true,
    processIdentity,
    traces: { url: `http://127.0.0.1:${port}/v1/traces`, headers: {}, timeoutMilliseconds: 500 },
    logs: { url: `http://127.0.0.1:${port}/v1/logs`, headers: {}, timeoutMilliseconds: 500 },
    constructionCleanupTimeoutMilliseconds: 500,
    defaultAttributes: placed ? { "host.name": host } : {},
    exportedAttributePaths: [
      ...(placed ? ["host.name"] : []),
      "rpc.method",
      "origin.git",
      "query.stage",
      "query.scope",
      "mailbox.deadline",
      "mailbox.origin",
      "mailbox.interrupted",
      "mailbox.phase",
      "mailbox.range",
      "mailbox.request_age",
    ],
    exportedAttributeValues: {
      "origin.git": ["deadline", "cooldown", "busy"],
      "query.stage": ["history", "rank", "encodings"],
      "query.scope": ["unfiltered", "participant"],
      "mailbox.deadline": [...deadlineStages],
      "mailbox.origin": [
        "bus_attention",
        "bus_read",
        "bus_wait",
        "bus_wake",
        "bus_observe_wake",
        "codex_delivery",
      ],
      "mailbox.phase": ["headers", "body"],
      "mailbox.interrupted": [...tracedMailboxRequests],
      "mailbox.range": ["0", "1-500", "501-4000", "4001-32000", "32001+"],
      "mailbox.request_age": ["under_1s", "1_to_5s", "5_to_9s", "9s_or_more"],
      "rpc.method": [
        "membership.join",
        "membership.leave",
        "membership.takeover",
        "membership.ownedAddresses",
        "messaging.publish",
        "messaging.activity",
        "mailbox.attention",
        "mailbox.read",
        "mailbox.wait",
        "mailbox.ack",
        "orientation.orient",
        "orientation.bulletin",
        "orientation.directory",
        "queries.run",
        "queries.peers",
        "queries.sparql",
        "queries.history",
        "queries.list",
        "wake.wake",
        "wake.observeWake",
        "wake.checkWakeBinding",
        "wake.reconcile",
      ],
    },
    exportedNames: [
      "mailbox.deadline",
      "Bus.ack",
      "Bus.activity",
      "Bus.attention",
      "Bus.attentionWindow",
      "Bus.checkWakeBinding",
      "Bus.deliver",
      "Bus.join",
      "Bus.leave",
      "Bus.observeWake",
      "Bus.observeWake.snapshot",
      "Bus.originFor",
      "Bus.owned",
      "Bus.peers",
      "Bus.pending",
      "Bus.publish",
      "Bus.publish.store",
      "Bus.read",
      "Bus.wait",
      "Bus.wake",
      "Bus.wakeEntries",
      "Bus.withOwner",
      "Codex.deliverOnce",
      "Codex.resident",
      "Codex.resume",
      "Ledger.admit",
      "Ledger.append",
      "Ledger.appendCommand",
      "Ledger.designate",
      "Ledger.direct",
      "Ledger.end",
      "Ledger.log",
      "Ledger.mailboxAt",
      "Ledger.mailboxCandidatesAt",
      "Ledger.mailboxEvidenceAt",
      "Ledger.mailboxRouteSubjectsAt",
      "Ledger.ownershipEraAt",
      "Ledger.presenceAt",
      "Ledger.read",
      "Ledger.readAt",
      "Ledger.readCommand",
      "Ledger.readEntry",
      "Ledger.remoteWakeScan",
      "Ledger.sourceCommitAt",
      "QueryGateway.inspect",
      "QueryGateway.jsonld",
      "QueryGateway.pin",
      "QueryGateway.sparql",
    ],
  };
}
