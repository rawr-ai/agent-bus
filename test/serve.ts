/** Direct fixtures supply their own Bus layer in place of a Habitat application. */

import { queryPool } from "@agent-bus/coordination/providers/memory/permits";
import { QueryGateway } from "@agent-bus/store/contract";
import { Effect, Layer } from "effect";
import { McpServer } from "effect/ai";
import { BusToolkit } from "../plugins/server/mcp/bus/src/toolkit.ts";
import { records } from "../services/bus/src/service/db/stores/orientation.ts";
import { orientationReader } from "../services/bus/src/service/model/policy/index.ts";
import { makeQueryExecution } from "../services/bus/src/service/model/policy/query-execution.ts";
import {
  mailboxOperations,
  makeMailboxReader,
} from "../services/bus/src/service/modules/mailbox/model/policy/index.ts";
import { membershipOperations } from "../services/bus/src/service/modules/membership/model/policy/index.ts";
import { messagingOperations } from "../services/bus/src/service/modules/messaging/model/policy/index.ts";
import { orientationOperations } from "../services/bus/src/service/modules/orientation/model/policy/index.ts";
import { wakeOperations } from "../services/bus/src/service/modules/wake/model/policy/index.ts";
import { Ledger } from "../src/Ledger.ts";
import { listener } from "../src/local-http.ts";
import { BusFixture } from "./bus-fixture.ts";
import { runDeliverer } from "./delivery.ts";

const BusHandlers = BusToolkit.toLayer(
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const gateway = yield* QueryGateway;
    const fixture = yield* BusFixture;
    const mailbox = mailboxOperations(makeMailboxReader(fixture.mailbox));
    const pool = queryPool();
    const operations = makeQueryExecution(gateway, pool, records);
    const timedOrient = orientationReader(gateway, pool, records);
    const orientation = orientationOperations(fixture.designation(ledger, gateway), timedOrient);
    const membership = membershipOperations(fixture, timedOrient);
    const messaging = messagingOperations(fixture);
    const wake = wakeOperations(fixture.wake, fixture);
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

/** In-process fixtures inject the fixture directly. The installed listener receives Habitat registrations. */
const registrations = McpServer.toolkit(BusToolkit).pipe(Layer.provide(BusHandlers));

export const layerHttp = (options: { readonly port: number; readonly version: string }) =>
  listener(options, registrations);

export const layer = (options: {
  readonly port: number;
  readonly version: string;
  /** The Codex CLI whose app-server queues nudges. */
  readonly codex: string | undefined;
}) =>
  Layer.mergeAll(
    layerHttp(options),
    Layer.effectDiscard(Effect.forkScoped(runDeliverer(options.codex)))
  );
