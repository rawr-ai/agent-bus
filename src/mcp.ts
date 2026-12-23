import { Context, Effect, Layer } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { Bus } from "./Bus.ts";
import { Ledger } from "./Ledger.ts";
import { mailGuidance } from "./mail-guidance.ts";
import { mailboxOperations } from "./mailbox-operations.ts";
import { BusToolkit } from "./mcp-toolkit.ts";
import {
  membershipOperations,
  messagingOperations,
  orientationOperations,
  wakeOperations,
} from "./participant-operations.ts";
import { QueryGateway } from "./Query.ts";
import { makeQueryExecution } from "./query-execution.ts";
import { busSkill } from "./skill.ts";

export { ownedAddresses } from "./participant-operations.ts";

const BusHandlers = BusToolkit.toLayer(
  Effect.gen(function* () {
    const bus = yield* Bus;
    const ledger = yield* Ledger;
    const gateway = yield* QueryGateway;
    const environment = Context.make(Bus, bus).pipe(
      Context.add(Ledger, ledger),
      Context.add(QueryGateway, gateway)
    );
    const mailbox = mailboxOperations(bus);
    const { pool, operations } = yield* makeQueryExecution;
    const orientation = orientationOperations(environment, pool);
    const membership = membershipOperations(bus, orientation.withOrientation);
    const messaging = messagingOperations(bus);
    const wake = wakeOperations(bus);
    return {
      bus_join: membership.join,
      bus_takeover: membership.takeover,
      bus_publish: messaging.publish,
      bus_activity: messaging.activity,
      bus_directory: orientation.directory,
      bus_bulletin: orientation.bulletin,
      bus_orient: orientation.orient,
      bus_attention: mailbox.attention,
      bus_read: mailbox.read,
      bus_wait: mailbox.wait,
      bus_ack: mailbox.ack,
      bus_wake: wake.wake,
      bus_observe_wake: wake.observeWake,
      bus_check_wake_binding: wake.checkWakeBinding,
      bus_owned_addresses: membership.ownedAddresses,
      bus_peers: operations.peers,
      bus_history: operations.history,
      bus_query: operations.sparql,
      bus_run_query: operations.run,
      bus_queries: operations.list,
      bus_leave: membership.leave,
    };
  })
);

const instructions = `Agent Bus: Join once with bus_join at your own address; give delegates their own. Pass your own session id ($CLAUDE_CODE_SESSION_ID or $CODEX_THREAD_ID from your Claude/Codex shell, or your conversation id, never another session's). Take over only when the human directs it.
On a wake, call bus_read unless your task requires keeping mail unread. Follow bus_read recovery after errors. Ordinary reading needs no rejoin, and an empty or refused read is not a reason to join. For bus_publish replies, choose the recipients in to and set replyTo to the message id. Pause with bus_activity. A finished delegate or one-shot run calls bus_leave before it exits.
${mailGuidance}`;

/** The bus tools as a streamable HTTP MCP endpoint at `/mcp` on the surrounding router. */
export const layerHttp = (version: string) =>
  McpServer.layerHttp({
    name: "agent-bus",
    version,
    instructions,
    path: "/mcp",
    protocols: [
      McpProtocol.v2026_07_28,
      McpProtocol.v2025_11_25,
      McpProtocol.v2025_06_18,
      McpProtocol.v2025_03_26,
    ],
    allowSessionTermination: true,
    // The catalogue never changes, so there is nothing to subscribe to.
    allowSubscriptions: false,
    registrations: Layer.mergeAll(
      McpServer.toolkit(BusToolkit).pipe(Layer.provide(BusHandlers)),
      McpServer.skill(busSkill)
    ),
  });
