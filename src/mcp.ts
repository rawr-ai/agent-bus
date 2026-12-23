import { Context, Effect, Layer } from "effect";
import { McpProtocol, McpServer, Toolkit } from "effect/ai";
import { Bus, ORIENTATION_JOIN_TOO_LARGE } from "./Bus.ts";
import { InvalidQuery, type Runtime, validSession } from "./domain.ts";
import { withRequestOrigin } from "./fluree-request-summary.ts";
import { Ledger } from "./Ledger.ts";
import { mailGuidance } from "./mail-guidance.ts";
import { mailboxOperations } from "./mailbox-operations.ts";
import * as Tools from "./mcp-tools.ts";
import { updateBulletin, updateDirectory } from "./Orientation.ts";
import { orient } from "./OrientationView.ts";
import { type OrientRequest } from "./orientation-model.ts";
import { QueryGateway } from "./Query.ts";
import { MAX_ENVELOPE_BYTES } from "./query-contract.ts";
import { makeQueryExecution } from "./query-execution.ts";
import { busSkill } from "./skill.ts";
import { MAX_WAIT_SECONDS } from "./timing.ts";

/** Ownership observation deliberately bypasses Bus.owned, which records activity. */
export const ownedAddresses = Effect.fn("Mcp.ownedAddresses")(function* (
  session: string | undefined,
  runtime: Runtime
) {
  if (!validSession(session)) {
    return yield* new InvalidQuery({
      message: "Pass your runtime's own usable session id as session.",
    });
  }
  const bus = yield* Bus;
  const peers = yield* bus.peers;
  return {
    addresses: peers
      .filter((peer) => peer.presence.session === session && peer.presence.runtime === runtime)
      .map((peer) => peer.address)
      .sort(),
  };
});

const BusToolkit = Toolkit.make(
  Tools.Join,
  Tools.Takeover,
  Tools.Publish,
  Tools.SetActivity,
  Tools.Directory,
  Tools.Bulletin,
  Tools.Orient,
  Tools.Attention,
  Tools.Read,
  Tools.Wait,
  Tools.Ack,
  Tools.Wake,
  Tools.ObserveWake,
  Tools.CheckWakeBinding,
  Tools.Owned,
  Tools.ListPeers,
  Tools.History,
  Tools.Query,
  Tools.RunQuery,
  Tools.Queries,
  Tools.Leave
);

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
    const timedOrient = (input: typeof OrientRequest.Type, budget?: number) =>
      orient(input, budget, pool).pipe(Effect.provideService(QueryGateway, gateway));
    const withOrientation = <T extends object>(joined: T, cwd: string) => {
      const fallback = {
        status: "UNAVAILABLE" as const,
        reason: "INADMISSIBLE" as const,
        section: "result" as const,
        message: ORIENTATION_JOIN_TOO_LARGE,
        recovery: { tool: "bus_orient" as const, input: { cwd } },
      };
      const occupied = Buffer.byteLength(JSON.stringify({ ...joined, orientation: null }), "utf8");
      const remaining = Math.max(0, MAX_ENVELOPE_BYTES - occupied + 4);
      return timedOrient({ cwd }, remaining).pipe(
        Effect.catchTag("InvalidQuery", () => Effect.succeed(fallback)),
        Effect.map((orientation) => ({
          ...joined,
          orientation:
            Buffer.byteLength(JSON.stringify({ ...joined, orientation }), "utf8") <=
            MAX_ENVELOPE_BYTES
              ? orientation
              : fallback,
        }))
      );
    };
    return {
      bus_join: ({ orient: requested, ...params }) =>
        bus.join({ ...params, session: params.session, orient: requested }).pipe(
          Effect.flatMap((joined) =>
            requested !== true ? Effect.succeed(joined) : withOrientation(joined, params.cwd)
          ),
          withRequestOrigin("bus_write")
        ),
      bus_takeover: ({ holder, orient: requested, ...params }) =>
        bus.join({ ...params, session: params.session, takeover: holder, orient: requested }).pipe(
          Effect.flatMap((joined) =>
            requested !== true ? Effect.succeed(joined) : withOrientation(joined, params.cwd)
          ),
          withRequestOrigin("bus_write")
        ),
      bus_publish: (params) =>
        bus.publish({ ...params, session: params.session }).pipe(
          Effect.map((sent) =>
            "status" in sent
              ? sent
              : {
                  id: sent.message.id,
                  ts: sent.message.ts,
                  ...(sent.wake === undefined ? {} : { wake: sent.wake }),
                  ...(sent.replayed === true ? { replayed: true as const } : {}),
                }
          ),
          withRequestOrigin("bus_write")
        ),
      bus_activity: (params) =>
        bus.activity({ ...params, session: params.session }).pipe(withRequestOrigin("bus_write")),
      bus_directory: (params) =>
        updateDirectory(params).pipe(Effect.provide(environment), withRequestOrigin("bus_write")),
      bus_bulletin: (params) =>
        updateBulletin(params).pipe(Effect.provide(environment), withRequestOrigin("bus_write")),
      bus_orient: (params) => timedOrient(params).pipe(withRequestOrigin("bus_orientation")),
      bus_attention: mailbox.attention,
      bus_read: mailbox.read,
      bus_wait: mailbox.wait,
      bus_ack: mailbox.ack,
      bus_wake: ({ session, fresh }) =>
        bus.wake(session, MAX_WAIT_SECONDS, fresh).pipe(withRequestOrigin("bus_wake")),
      bus_observe_wake: (params) =>
        bus.observeWake(params).pipe(withRequestOrigin("bus_observe_wake")),
      bus_check_wake_binding: (params) => bus.checkWakeBinding(params),
      bus_owned_addresses: ({ session, runtime }) =>
        ownedAddresses(session, runtime).pipe(Effect.provideService(Bus, bus)),
      bus_peers: operations.peers,
      bus_history: operations.history,
      bus_query: operations.sparql,
      bus_run_query: operations.run,
      bus_queries: operations.list,
      bus_leave: ({ address, session }) =>
        bus.leave(address, session).pipe(Effect.as({ address }), withRequestOrigin("bus_write")),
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
