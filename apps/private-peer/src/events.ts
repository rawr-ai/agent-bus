import type { WakePort } from "@agent-bus/forwarding/contract";
import { MAX_WAKE_OBSERVATION_BYTES } from "@agent-bus/protocol/wake";
import { WATCH_EVENT as EVENT, type WatchStore } from "@agent-bus/watches/contract";
import { Schema } from "effect";
import type { DirectTool, EventsProgram } from "mcp-openapi";
import type { PeerAccess } from "./identity";
import type { PeerActor } from "./tools";
import { wire } from "./wire";

interface WatchOptions {
  readonly identity: Pick<PeerAccess, "client">;
  readonly wake: WakePort;
  readonly watches: WatchStore;
}

const Filter = Schema.Struct({
  address: Schema.String.check(Schema.isStartingWith("chatgpt/"), Schema.isMinLength(9)),
});
const SubscriptionInput = Schema.Struct({
  ...Filter.fields,
  ticket: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/)).annotate({
    description:
      "Private watch ticket returned by bus_prepare_watch. Copy it unchanged; never publish or log it. It authorizes this watch only, never inbox reads or other tools.",
  }),
});
const decodeFilter = Schema.decodeUnknownSync(Filter, { onExcessProperty: "error" });
const decodeInput = Schema.decodeUnknownSync(SubscriptionInput, { onExcessProperty: "error" });
type AuthorizationOutcome =
  | ["account", "allowed" | "refused"]
  | [
      "subscription",
      (
        | "input_refused"
        | "context_refused"
        | "account_mismatch"
        | "watch_authority_refused"
        | "correlation_mismatch"
        | "native_observation_failed"
        | "scope_returned"
        | "cancelled"
      ),
    ]
  | [
      "delivery",
      "scope_refused" | "grant_refused" | "native_binding_failed" | "allowed" | "cancelled",
    ];
export type AuthorizationDiagnosticObserver = (...outcome: AuthorizationOutcome) => void;

const diagnosticLimits = { account: 8, subscription: 8, delivery: 32, maxRecords: 52 } as const;
const diagnosticPrefix = "[agent-bus] authorization-diagnostic ";

/** A synchronous writer and per-callback budget keep diagnostics bounded and behavior-inert. */
export const authorizationDiagnostics = (
  enabled: boolean | undefined,
  writer: (line: string) => void = (line) => console.error(line)
): AuthorizationDiagnosticObserver | undefined => {
  if (enabled !== true) return undefined;
  const counts = { account: 0, subscription: 0, delivery: 0 };
  const write = (record: Record<string, string | number>) => {
    try {
      const line =
        diagnosticPrefix + JSON.stringify({ ...record, timestamp: new Date().toISOString() });
      if (Buffer.byteLength(line, "utf8") <= 256) writer(line);
    } catch {
      // Diagnostics must not influence authorization, including when the writer fails.
    }
  };
  write({ type: "enabled", maxRecords: diagnosticLimits.maxRecords });
  return (callback, outcome) => {
    const count = counts[callback]++;
    if (count < diagnosticLimits[callback]) write({ type: "authorization", callback, outcome });
    else if (count === diagnosticLimits[callback]) write({ type: "exhausted", callback });
  };
};

/** Only a normal owning tool invocation can mint or replace explicit watch authority. */
export const prepareWatchTool = ({
  identity,
  wake,
  watches,
}: WatchOptions): DirectTool<PeerActor> => ({
  name: "bus_prepare_watch",
  description:
    "Prepare mail.wake for an address this conversation already owns. Uses normal conversation metadata and a fresh nonconsuming ownership observation. Returns private Events arguments containing a stable ticket for this exact holding; use them unchanged for subscription and refresh. Never send the ticket in Bus messages or use it as tool identity. It cannot read, publish, join or take over. An accepted subscription and actual idle wake are separate outcomes.",
  annotations: {
    openWorldHint: false,
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
  timeoutMs: 10_000,
  parameters: wire(Filter, []),
  outputSchema: wire(
    Schema.Struct({ event: Schema.Literal(EVENT), arguments: SubscriptionInput }),
    []
  ),
  execute: async (input, invocation) => {
    try {
      const { address } = decodeFilter(input);
      const { ticket } = await identity
        .client(invocation, { wake, watches })
        .prepare({ address }, { signal: invocation.signal });
      if (invocation.signal.aborted) throw new Error("Watch preparation refused.");
      const result = { event: EVENT, arguments: { address, ticket } };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch {
      return {
        isError: true,
        content: [
          { type: "text", text: "Watch preparation refused; no watching authority was returned." },
        ],
      };
    }
  },
});

/** The host owns leases, pending notices and delivery. Hosted decides access and wake evidence. */
export const eventsProgram = (
  options: WatchOptions & {
    readonly identity: PeerAccess;
    readonly diagnostics?: AuthorizationDiagnosticObserver | undefined;
    readonly storage: {
      readonly path: string;
      readonly maxBytes: number;
      readonly encryptionKey: string;
    };
  }
): EventsProgram => {
  const record: AuthorizationDiagnosticObserver = (...outcome) => {
    try {
      options.diagnostics?.(...outcome);
    } catch {
      // A supplied observer is also best-effort and cannot change a decision.
    }
  };
  return {
    namespace: "agent-bus-mail-wake-v1",
    storage: options.storage,
    limits: { maxCheckpointBytes: MAX_WAKE_OBSERVATION_BYTES },
    resolvePrincipal:
      options.diagnostics === undefined
        ? options.identity.resolveAccount
        : async (invocation) => {
            try {
              const account = await options.identity.resolveAccount(invocation);
              record("account", "allowed");
              return account;
            } catch (error) {
              record("account", "refused");
              throw error;
            }
          },
    canDiscover: (account, event, signal) =>
      event === EVENT && options.identity.checkAccountGrant(account.principal, signal),
    authorizeSubscription: async ({ account, event, arguments: input, invocation, signal }) => {
      if (signal.aborted || invocation.signal.aborted) {
        record("subscription", "cancelled");
        return undefined;
      }
      let failure: "input_refused" | "context_refused" = "input_refused";
      try {
        if (event !== EVENT) {
          record("subscription", "input_refused");
          return undefined;
        }
        const { address, ticket } = decodeInput(input);
        failure = "context_refused";
        const client = options.identity.client(invocation, {
          wake: options.wake,
          watches: options.watches,
          subscription: { principal: account.principal, ticket },
        });
        const decision = await client.subscribe({ address }, { signal });
        if (signal.aborted || invocation.signal.aborted) {
          record("subscription", "cancelled");
          return undefined;
        }
        record("subscription", decision.outcome);
        return decision.outcome === "scope_returned" ? decision.scope : undefined;
      } catch {
        record("subscription", signal.aborted || invocation.signal.aborted ? "cancelled" : failure);
        return undefined;
      }
    },
    authorizeDelivery: async (scope, { event, arguments: input, signal }) => {
      try {
        if (signal.aborted || event !== EVENT) {
          record("delivery", signal.aborted ? "cancelled" : "scope_refused");
          return { allowed: false };
        }
        const { address } = decodeInput(input);
        const client = options.identity.client({ signal }, { wake: options.wake, watch: scope });
        const decision = await client.delivery({ address }, { signal });
        const outcome = signal.aborted ? "cancelled" : decision;
        record("delivery", outcome);
        return { allowed: outcome === "allowed" };
      } catch {
        record("delivery", signal.aborted ? "cancelled" : "scope_refused");
        return { allowed: false };
      }
    },
    definitions: [
      {
        name: EVENT,
        description: "A wake notice for unread eligible mail at the held address.",
        inputSchema: wire(SubscriptionInput, []),
        payloadSchema: wire(Filter, []),
        source: {
          replay: "none",
          sample: async ({
            principal,
            filter,
            checkpoint,
            revision,
            generation,
            waitMs,
            signal,
          }) => {
            const { address } = decodeInput(filter);
            const client = options.identity.client(
              { signal },
              { wake: options.wake, watch: principal }
            );
            const sample = await client.sample({ address, waitMs, checkpoint }, { signal });
            if (signal.aborted) throw new Error("Wake observation denied.");
            if (sample.kind === "idle") return sample;
            return {
              kind: "occurrence",
              occurrence: {
                source: EVENT,
                partition: sample.partition,
                id: sample.id,
                timestamp: sample.timestamp,
                data: { address },
              },
              nextCheckpoint: sample.coverage,
              expectedRevision: revision,
              expectedGeneration: generation,
            };
          },
        },
      },
    ],
  };
};
