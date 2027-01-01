import { expect, spyOn } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AckResult, MIN_READ_RESULT_BYTES, ReadResult } from "@agent-bus/protocol/mailbox";
import { Message, Origin, Presence } from "@agent-bus/protocol/messages";
import { WriteResult } from "@agent-bus/protocol/orientation";
import { QueryEnvelope } from "@agent-bus/protocol/query";
import { BUILD } from "@agent-bus/protocol/version";
import { formatNudge } from "@agent-bus/protocol/wake";
import type { Ledger } from "@agent-bus/store/contract";
import { RequestOrigin } from "@agent-bus/store/observation";
import { checkReference } from "@agent-bus/viewer-contract";
import type { ViewerClient } from "@agent-bus/viewer-contract/rpc";
import type { ServerLocalPluginContext } from "@habitat-ai/sdk/plugins/server/local";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createORPCClient, isDefinedError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { Deferred, Effect, Exit, Fiber, Option, Schema, Scope } from "effect";
import { McpProtocol, McpSchema } from "effect/ai";
import { COMPACT_OUTPUT_BYTES } from "../apps/agent-bus/src/compact.ts";
import { compact } from "../apps/agent-bus/src/hooks.ts";
import { startStation } from "../apps/agent-bus/src/participant-station.ts";
import { stationLink } from "../apps/agent-bus/src/station-link.ts";
import * as transport from "../apps/agent-bus/src/station-transport.ts";
import {
  expectedTarget,
  type StationTarget,
  stationUrl,
  targetHeader,
} from "../apps/agent-bus/src/station-transport.ts";
import { createViewer } from "../apps/viewer/web.ts";
import type { busMcp } from "../plugins/server/mcp/bus/src/index.ts";
import type { AddressPermits } from "../resources/coordination/contract.ts";
import type { ServeBinding } from "../resources/installation/contract.ts";
import type { Native } from "../resources/native/contract.ts";
import { hookCalls } from "../resources/upstream/providers/loopback/hooks.ts";
import { type ModernHttp, modernHttp } from "../scripts/private-modern-http.ts";
import { mailboxServedDigest } from "../services/bus/src/service/model/policy/mailbox-record.ts";
import { cliProof, stationWakeProof } from "./habitat-cli-support.ts";
import { stationHistoryProof } from "./habitat-query-support.ts";
import { logValues, nativeCollector, orderedSpans, packet } from "./habitat-telemetry.ts";
import { bundledStation, ordinaryStation } from "./station-bundle.ts";

type BoundBus = ServerLocalPluginContext<typeof busMcp.services>["clients"]["bus"];
type Owner = ReturnType<BoundBus["withInvocation"]>;
interface ResidentWriter {
  readonly owner: Owner;
  readonly ledger: Ledger["Service"];
  readonly native: Native;
  readonly installation: string;
}

// The fixture pauses the first acknowledgement before append for the permit race
// and after commit for the lost HTTP reply.
interface AckGate {
  readonly address: string;
  readonly held: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly appends: number;
  readonly reads: number;
  readonly finished: boolean;
}

const stationReadLimit = 4 * 1024 * 1024;
const sender = "fixture/sender";
const sessionFor = (address: string) => "owner-" + address;

export function retainedOriginProof(
  { owner, ledger, native, installation: resident }: ResidentWriter,
  scenario: "retained-local" | "retained-foreign" | "retained-unknown"
) {
  return Effect.gen(function* () {
    const inbox = "fixture/inbox";
    // Before migration, either installation could have recorded the same host and path.
    const local = scenario === "retained-local";
    const installation = local
      ? resident
      : scenario === "retained-foreign"
        ? crypto.randomUUID()
        : undefined;
    const session = sessionFor(sender);
    const origin = new Origin({ host: "same-host", cwd: "/retained/repo" });
    const row = new Message({
      id: Bun.randomUUIDv7(),
      ts: new Date().toISOString(),
      from: sender,
      to: ["*"],
      body: "retained join",
      kind: "presence",
      origin,
      presence: new Presence({
        runtime: "other",
        session,
        ...(installation === undefined ? {} : { installation }),
        status: "joined",
        topics: [],
      }),
    });
    const { cut } = yield* ledger.presenceAt();
    const admitted = yield* ledger.admitWithStart(
      row,
      {
        version: 1,
        kind: "start",
        operation: row.id,
        address: sender,
        run: row.id,
        origin: "join",
        position: cut.head,
      },
      cut
    );
    expect(admitted.status).toBe("ADMITTED");
    const retained = yield* ledger.presenceAt();
    const recorded = retained.entries.at(-1);
    expect(recorded).toMatchObject({ origin, presence: { session } });
    expect(recorded?.presence?.installation).toBe(installation);
    const lookup = yield* Effect.acquireRelease(
      Effect.sync(() => spyOn(native, "originFor").mockReturnValue(Effect.succeed(origin))),
      (spy) => Effect.sync(() => spy.mockRestore())
    );

    // Existing session authority still allows these writes through the resident client.
    const publisher = { from: sender, session };
    const sent = yield* owner.messaging.publish({
      ...publisher,
      to: [inbox],
      body: "retained",
    });
    const directory = yield* owner.orientation.directory({
      ...publisher,
      operation: Bun.randomUUIDv7(),
      expected: null,
      audience: [inbox],
      directory: { id: "retained", name: "Retained", aliases: ["/repo"], concerns: [] },
    });
    const bulletin = yield* owner.orientation.bulletin({
      ...publisher,
      operation: Bun.randomUUIDv7(),
      expected: null,
      scope: { kind: "programme" },
      action: "publish",
      body: "Update",
    });
    if (!sent.id || !directory.notification || !bulletin.notification)
      throw new Error("Missing retained holder publication or notification");
    yield* owner.membership.leave({ address: sender, session });
    const { entries } = yield* ledger.read(retained.cut.head);
    expect(entries.map(({ message }) => message.presence?.status ?? message.id)).toEqual([
      sent.id,
      directory.notification.id,
      bulletin.notification.id,
      "left",
    ]);
    expect(lookup.mock.calls).toEqual(local ? Array(4).fill([origin.cwd]) : []);
    for (const { message } of entries) {
      if (local) expect(message.origin).toEqual(origin);
      else expect(Object.hasOwn(message, "origin")).toBe(false);
    }
  });
}

export interface StationFixture {
  readonly stationRoot: string;
  readonly writes?: boolean;
  readonly ordinary?: boolean;
  readonly prepare?:
    | ((membership: Owner["membership"], ledger: Ledger["Service"]) => Effect.Effect<void, unknown>)
    | undefined;
  readonly key?: string;
  readonly peer: string;
}

// Discard the first complete response for each selected private tool. Counting
// sends here also catches automatic retries that the ledger would deduplicate.
function loseReplies(names: readonly string[]) {
  const exchange = transport.stationExchange;
  const sent: string[] = [];
  const lost = new Map<string, unknown>();
  const intercept: typeof exchange = (link) => {
    const send = exchange(link);
    return async (request) => {
      const name = request.headers.get("mcp-name");
      if (!name || !names.includes(name)) return send(request);
      sent.push(name);
      const response = await send(request);
      if (lost.has(name)) return response;
      lost.set(name, await response.json());
      throw new Error("Lost private reply");
    };
  };
  return { sent, lost, intercept };
}

interface StationWriter {
  readonly ledger: Ledger["Service"];
  readonly binding: ServeBinding;
  readonly appends: () => number;
}
type OpenStationWriter = (
  prepare?: StationFixture["prepare"],
  ordinary?: boolean
) => Effect.Effect<StationWriter, never, Scope.Scope>;

function stationWithLoss(
  remote: StationFixture,
  open: OpenStationWriter,
  names: readonly string[],
  prepare?: StationFixture["prepare"]
) {
  return Effect.gen(function* () {
    const first = yield* Scope.fork(yield* Scope.Scope);
    const writer = yield* open(prepare).pipe(Scope.provide(first));
    const { ledger, binding } = writer;
    const target = { ...binding, station: remote.peer, authority: binding.installation };
    const link = { root: remote.stationRoot, target };
    const { sent, lost, intercept } = loseReplies(names);
    const ready = Promise.withResolvers<URL>();
    yield* Effect.acquireUseRelease(
      Effect.sync(() => spyOn(transport, "stationExchange").mockImplementation(intercept)),
      () => startStation(0, link, ready.resolve),
      (spy) => Effect.sync(() => spy.mockRestore())
    );
    const url = yield* Effect.promise(() => ready.promise);
    const july = modernHttp(url, "participant", {}, { name: "agent-bus", version: BUILD });
    const november = yield* Effect.acquireRelease(
      Effect.sync(() => new Client({ name: "participant", version: "1" })),
      (client) => Effect.promise(() => client.close())
    );
    const connection = new StreamableHTTPClientTransport(url);
    yield* Effect.promise(() => november.connect(connection));
    expect(connection.protocolVersion).toBe(McpProtocol.v2025_11_25.protocolVersion);
    const session = connection.sessionId;
    expect(session).toBeTruthy();
    const catalogue = yield* Effect.promise(() => november.listTools());
    expect(
      catalogue.tools.find((tool) => tool.name === "bus_publish")?.inputSchema.required
    ).not.toContain("operation");
    const restart = Effect.gen(function* () {
      yield* Scope.close(first, Exit.void);
      expect(existsSync(join(remote.stationRoot, "bus.sock"))).toBe(false);

      // Keep both local clients and the station running across a fresh Habitat
      // writer opening on the original installation and Fluree history.
      const next = yield* open(prepare);
      expect(next.binding).toEqual(binding);
      expect(next.ledger).not.toBe(ledger);
      return next;
    });
    return {
      ...writer,
      port: Number(url.port),
      july,
      november,
      connection,
      session,
      sent,
      lost,
      restart,
    };
  });
}

function joinStationSender(july: ModernHttp) {
  return Effect.gen(function* () {
    const holder = { address: sender, session: sessionFor(sender) };
    const joined = yield* Effect.promise(() =>
      july.callTool({
        name: "bus_join",
        arguments: { ...holder, runtime: "other", cwd: "/station" },
      })
    );
    expect(joined.isError).not.toBe(true);
    expect(joined.structuredContent).toMatchObject({ address: sender });
    return holder;
  });
}

export function stationHistoryClientProof(remote: StationFixture, open: OpenStationWriter) {
  return Effect.gen(function* () {
    const { july, november, ledger } = yield* stationWithLoss(remote, open, []);
    const holder = yield* joinStationSender(july);
    yield* stationHistoryProof({
      july,
      november,
      ledger,
      sender: { from: holder.address, session: holder.session },
    });
  });
}

export function stationCompactProof(remote: StationFixture, open: OpenStationWriter) {
  return Effect.gen(function* () {
    const name = "bus_owned_addresses";
    const address = "codex/compact";
    const cwd = "/station";
    const native = (id: string) => ({
      address,
      cwd,
      runtime: "codex" as const,
      session: id,
      codexThreadId: id,
    });
    const original = native(Bun.randomUUIDv7());
    const successor = native(Bun.randomUUIDv7());
    const { port, november, july, ledger, restart, sent, lost, connection, session } =
      yield* stationWithLoss(remote, open, [name], (membership, store) =>
        Effect.gen(function* () {
          // Each authority seeds its own native holding inside the fixture invocation.
          const holder = (yield* store.presenceAt()).entries.find(
            (entry) => entry.from === address
          );
          if (holder) {
            expect(holder.presence?.installation).toBe(remote.peer);
            yield* membership.takeover({ ...successor, holder: holder.id });
          } else {
            yield* membership.join(original);
          }
        })
      );
    yield* joinStationSender(july);
    const initial = yield* ledger.mailboxAt(address, (yield* ledger.presenceAt()).cut);
    if (initial.status !== "FOUND") throw new Error("Missing compact mailbox");
    const cursor = initial.position;
    const mail = yield* Effect.promise(() =>
      july.callTool({
        name: "bus_publish",
        arguments: { from: sender, session: sessionFor(sender), body: "pending", to: [address] },
      })
    );
    const id = mail.structuredContent?.id;
    if (typeof id !== "string") throw new Error("Missing pending message");
    const before = yield* ledger.end;
    const observe = (session: string) =>
      Effect.promise(() => november.callTool({ name, arguments: { session, runtime: "codex" } }));
    const recover = (session_id: string, path = cwd) => {
      const payload = { session_id, cwd: path, hook_event_name: "SessionStart", source: "compact" };
      return compact(port, "codex", () => new Blob([JSON.stringify(payload)]).stream());
    };
    const { ownedAddresses } = hookCalls(port);

    // The private reply was lost despite a real holding. Never infer vacancy
    // or issue recovery instructions from an incomplete observation.
    expect(yield* recover(original.session)).toEqual(Option.none());
    expect(sent).toEqual([name]);
    expect(lost.get(name)).toMatchObject({
      result: { structuredContent: { addresses: [address] } },
    });
    expect((yield* observe(original.session)).structuredContent).toEqual({ addresses: [address] });
    expect(yield* ownedAddresses(original.session, "claude")).toEqual({ addresses: [] });
    const context = Option.getOrThrow(yield* recover(original.session));
    expect(context).toContain(JSON.stringify([address]));
    expect(context).toContain(JSON.stringify({ cwd }));
    expect(context).not.toContain(original.session);
    // Even a complete lookup must not produce partial recovery instructions.
    expect(yield* recover(original.session, "/" + "x".repeat(COMPACT_OUTPUT_BYTES))).toEqual(
      Option.none()
    );
    expect(yield* ledger.end).toBe(before);

    const next = yield* restart;
    const { cut } = yield* next.ledger.presenceAt();
    expect(cut.head).toBe(before + 1);
    expect((yield* observe(original.session)).structuredContent).toEqual({ addresses: [] });
    expect(connection.sessionId).toBe(session);
    expect(yield* ownedAddresses(original.session, "codex")).toEqual({ addresses: [] });
    expect(yield* recover(original.session)).toEqual(Option.none());
    expect(Option.getOrThrow(yield* recover(successor.session))).toBe(context);
    const unread = yield* Effect.promise(() =>
      july.callTool({
        name: "bus_read",
        arguments: { address, session: successor.session, peek: true },
      })
    );
    expect(unread.structuredContent).toMatchObject({
      messages: [{ id }],
      receipt: { from: cursor, replayed: false },
    });

    // Empty ownership succeeded above. An unavailable authority fails the
    // same lookup, though the compact hook stays quiet in both cases.
    rmSync(join(remote.stationRoot, remote.peer + ".key"));
    expect(yield* Effect.flip(ownedAddresses(successor.session, "codex"))).toMatchObject({
      _tag: "BusCallError",
    });
    expect(yield* recover(successor.session)).toEqual(Option.none());
    expect(yield* next.ledger.end).toBe(cut.head);
    expect(yield* next.ledger.mailboxAt(address, cut)).toMatchObject({
      status: "FOUND",
      position: cursor,
    });
  });
}

export function stationWriteProof(remote: StationFixture, open: OpenStationWriter) {
  return Effect.gen(function* () {
    const { ledger, binding, july, november, sent, lost, connection, session, restart } =
      yield* stationWithLoss(remote, open, ["bus_publish", "bus_activity"]);
    const holder = yield* joinStationSender(july);
    const { entries, cut } = yield* ledger.presenceAt();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      from: sender,
      presence: { session: holder.session, installation: remote.peer },
    });
    expect(entries[0]).not.toHaveProperty("origin");
    const message = {
      from: sender,
      session: holder.session,
      to: ["fixture/inbox"],
      body: "station",
      operation: Bun.randomUUIDv7(),
    };
    const command = { ...holder, activity: "inactive", operation: Bun.randomUUIDv7() };
    const publish = (args = message) =>
      Effect.promise(() => november.callTool({ name: "bus_publish", arguments: args }));
    const activity = (args = command) =>
      Effect.promise(() => july.callTool({ name: "bus_activity", arguments: args }));
    const uncertain = (reply: unknown, operation: string) => {
      expect(reply).toMatchObject({
        isError: true,
        _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
        content: [
          {
            type: "text",
            text: expect.stringMatching(new RegExp("uncertain.*retry.*" + operation, "i")),
          },
        ],
      });
      expect(reply).not.toHaveProperty("structuredContent");
    };
    uncertain(yield* publish(), message.operation);
    uncertain(yield* activity(), command.operation);
    expect(sent).toEqual(["bus_publish", "bus_activity"]);
    const stored = yield* ledger.readEntry(message.operation);
    if (stored.status !== "FOUND") throw new Error("Missing station publication");
    expect(stored.t).toBe(cut.head + 1);
    expect(stored.message).toMatchObject({
      id: message.operation,
      from: sender,
      to: message.to,
      body: message.body,
    });
    expect(stored.message).not.toHaveProperty("origin");
    const posted = { id: message.operation, ts: stored.message.ts };
    const applied = {
      status: "APPLIED",
      operation: command.operation,
      activity: "inactive",
      mutes: [],
      cut: { incarnation: binding.incarnation, head: cut.head + 2 },
    };
    expect(lost.get("bus_publish")).toMatchObject({ result: { structuredContent: posted } });
    expect(lost.get("bus_activity")).toMatchObject({ result: { structuredContent: applied } });
    expect(yield* ledger.end).toBe(applied.cut.head);
    const next = yield* restart;
    expect(yield* next.ledger.end).toBe(applied.cut.head);
    const newer = { ...command, operation: Bun.randomUUIDv7(), activity: "active" };
    const head = applied.cut.head + 1;
    expect((yield* activity(newer)).structuredContent).toMatchObject({
      status: "APPLIED",
      operation: newer.operation,
      activity: "active",
      cut: { head },
    });
    expect((yield* publish()).structuredContent).toMatchObject({ ...posted, replayed: true });
    expect((yield* activity()).structuredContent).toEqual(applied);
    expect(connection.sessionId).toBe(session);
    expect(sent.slice(2)).toEqual(["bus_activity", "bus_publish", "bus_activity"]);
    expect((yield* activity({ ...command, activity: "active" })).structuredContent).toEqual({
      status: "IDENTITY_MISMATCH",
      operation: command.operation,
    });
    expect((yield* activity({ ...command, session: "another" })).structuredContent).toEqual({
      status: "IDENTITY_MISMATCH",
      operation: command.operation,
    });
    for (const [change, tag] of [
      [{ body: "changed" }, "InvalidQuery"],
      [{ session: "another" }, "NotOwner"],
    ] as const) {
      const denied = yield* publish({ ...message, ...change });
      expect(denied).toMatchObject({
        isError: true,
        _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag } },
      });
      expect(denied.structuredContent).toBeUndefined();
    }
    expect(yield* next.ledger.end).toBe(head);
    expect((yield* next.ledger.read(cut.head)).entries.map(({ message }) => message)).toEqual([
      stored.message,
    ]);
    const commands = (yield* next.ledger.log(head)).filter((row) => row.kind === "command");
    expect(commands.map(({ t }) => t)).toEqual([applied.cut.head, head]);
    expect(commands).toMatchObject(
      [command, newer].map(({ operation, ...intent }) => ({
        operation,
        command: { ...intent, run: entries[0]?.id },
      }))
    );
  });
}

// The notification is pending when ownership changes. Keep both clients
// alive so the other client can recover the operation against a new writer.
export function stationParticipantProof(remote: StationFixture, open: OpenStationWriter) {
  return Effect.gen(function* () {
    const { july, november, ledger, lost, sent, restart, connection, session } =
      yield* stationWithLoss(remote, open, ["bus_directory", "bus_takeover", "bus_leave"]);
    const viaJuly = (name: string, args: object) =>
      Effect.promise(() => july.callTool({ name, arguments: args }));
    const viaNovember = (name: string, args: Record<string, unknown>) =>
      Effect.promise(() => november.callTool({ name, arguments: args }));
    const publisher = yield* joinStationSender(july);
    const address = "claude/guidance";
    const original = { address, session: "original" };
    const successor = { address, session: "successor" };
    const member = { runtime: "claude", cwd: "/station" };
    const joined = yield* viaJuly("bus_join", { ...original, ...member });
    expect(joined.structuredContent).toMatchObject({ address });
    const before = yield* ledger.presenceAt();
    const holder = before.entries.find((e) => e.from === address)?.id;
    if (!holder) throw new Error("Missing original holder");
    const claim = { ...successor, ...member, holder, orient: true };
    const request = {
      from: sender,
      session: publisher.session,
      operation: Bun.randomUUIDv7(),
      expected: null,
      audience: [address],
      directory: {
        id: "station",
        name: "Station",
        aliases: [member.cwd],
        concerns: [{ id: "delivery", name: "Delivery", topic: "delivery" }],
      },
    };
    const uncertain = (reply: unknown, guidance: RegExp) => {
      expect(reply).toMatchObject({
        isError: true,
        _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
        content: [{ type: "text", text: expect.stringMatching(guidance) }],
      });
      expect(reply).not.toHaveProperty("structuredContent");
    };
    uncertain(
      yield* viaJuly("bus_directory", request),
      new RegExp("uncertain.*retry.*" + request.operation + ".*null", "i")
    );
    expect(sent).toEqual(["bus_directory"]);
    const saved = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ result: Schema.Struct({ structuredContent: WriteResult }) })
    )(lost.get("bus_directory"));
    const { notification } = saved.result.structuredContent;
    if (!notification) throw new Error("Missing committed directory notice");
    expect(notification).toMatchObject({ from: sender, to: [address] });
    expect(saved.result.structuredContent).toMatchObject({
      status: "APPLIED",
      operation: request.operation,
      expected: null,
      revision: request.operation,
    });
    const refused = yield* viaNovember("bus_join", { ...member, ...successor });
    expect(refused).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "NotOwner" } },
      content: [{ type: "text", text: expect.stringContaining(holder) }],
    });
    const membership = /bus_owned_addresses.*bus_peers/s;
    uncertain(yield* viaNovember("bus_takeover", claim), membership);
    expect(sent).toEqual(["bus_directory", "bus_takeover"]);
    expect(lost.get("bus_takeover")).toMatchObject({
      result: {
        structuredContent: {
          address,
          cursor: joined.structuredContent?.cursor,
          orientation: { directory: { revision: request.operation } },
        },
      },
    });
    const head = yield* ledger.end;
    const next = yield* restart;
    expect(connection.sessionId).toBe(session);
    const owned = (session: string) =>
      viaJuly("bus_owned_addresses", { session, runtime: member.runtime }).pipe(
        Effect.map((r) => r.structuredContent)
      );
    expect(yield* owned(original.session)).toEqual({ addresses: [] });
    expect(yield* owned(successor.session)).toEqual({ addresses: [address] });
    // The original holder is stale after the transfer. A refusal must name
    // the new join without disclosing the successor's private session.
    const current = (yield* next.ledger.presenceAt()).entries.find(
      (e) => e.from === address && e.presence?.session === successor.session
    )?.id;
    if (!current || current === holder) throw new Error("Missing takeover");
    const denied = yield* viaJuly("bus_takeover", { ...claim, session: original.session });
    expect(denied).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "NotOwner" } },
      content: [{ type: "text", text: expect.stringContaining(current) }],
    });
    expect(JSON.stringify(denied.content)).not.toContain(successor.session);
    expect(yield* next.ledger.end).toBe(head);

    // Advance the designation before retrying. A lookup of the current
    // directory cannot stand in for the original notification receipt.
    const replacement = {
      ...request,
      operation: Bun.randomUUIDv7(),
      expected: request.operation,
      directory: { ...request.directory, name: "Updated station" },
      audience: ["fixture/elsewhere"],
    };
    expect((yield* viaJuly("bus_directory", replacement)).structuredContent).toMatchObject({
      status: "APPLIED",
      operation: replacement.operation,
      expected: request.operation,
      revision: replacement.operation,
      notification: { to: replacement.audience },
    });
    expect(yield* next.ledger.end).toBe(head + 1);
    const retry = yield* viaNovember("bus_directory", request);
    expect(retry.structuredContent).toMatchObject({
      status: "APPLIED",
      operation: request.operation,
      expected: null,
      revision: request.operation,
      notification,
    });
    expect(
      (yield* viaJuly("bus_directory", { ...request, audience: [sender] })).structuredContent
    ).toMatchObject({ status: "IDENTITY_MISMATCH", operation: request.operation, expected: null });
    const stale = { ...request, operation: Bun.randomUUIDv7() };
    expect((yield* viaNovember("bus_directory", stale)).structuredContent).toMatchObject({
      status: "CONFLICT",
      operation: stale.operation,
      expected: null,
      current: replacement.operation,
    });
    expect(yield* next.ledger.end).toBe(head + 1);
    const notices = (yield* next.ledger.read(before.cut.head)).entries.filter(
      ({ message }) => message.kind === "message"
    );
    expect(notices.map(({ message }) => message)).toEqual([
      notification,
      expect.objectContaining({ to: replacement.audience }),
    ]);
    expect((yield* viaJuly("bus_read", successor)).structuredContent).toMatchObject({
      messages: [{ id: notification.id, from: sender, to: [address], body: notification.body }],
    });

    const bulletin = {
      from: sender,
      session: publisher.session,
      operation: Bun.randomUUIDv7(),
      expected: null,
      scope: { kind: "concern", directory: request.directory.id, concern: "delivery" },
      action: "publish",
      body: "Delivery guidance",
    };
    expect((yield* viaNovember("bus_bulletin", bulletin)).structuredContent).toMatchObject({
      status: "APPLIED",
      operation: bulletin.operation,
      expected: null,
      revision: bulletin.operation,
      notification: { to: ["#delivery"] },
    });
    // The direct recipient did not subscribe to the concern.
    expect((yield* viaJuly("bus_read", successor)).structuredContent).toMatchObject({
      messages: [],
    });
    uncertain(yield* viaJuly("bus_leave", successor), membership);
    expect(lost.get("bus_leave")).toMatchObject({ result: { structuredContent: { address } } });
    expect(sent.filter((name) => name === "bus_leave")).toHaveLength(1);
    expect(yield* owned(successor.session)).toEqual({ addresses: [] });
    expect((yield* viaNovember("bus_peers", {})).structuredContent).toMatchObject({
      peers: [{ address: sender }],
    });
  });
}

// Each batch below exhausts a single direct message. Its receipt must
// describe that message at the data cut immediately preceding the append.
const savedAck = (from: number, through: number, id: string) => ({
  status: "FOUND",
  t: through + 1,
  record: {
    kind: "ack",
    from,
    through,
    dataCut: { head: through },
    servedCount: 1,
    servedDigest: mailboxServedDigest([id]),
  },
});

// Inspect only the batches received by the time this station has exited.
// The authority runs with tracing disabled. Its spans cannot satisfy this check.
function stationTraces(batches: string[], expected: { covered: number; resumes: number }) {
  const instances = new Set<string>();
  for (const body of batches) {
    for (const { resource } of packet(body).resourceSpans) {
      const labels = Object.fromEntries(
        resource.attributes.map(({ key, value }) => [key, value.stringValue])
      );
      expect(labels).toEqual({
        "service.name": "agent-bus",
        "service.version": BUILD,
        "service.instance.id": expect.any(String),
        "habitat.process.role": "station",
        "host.name": "pro",
      });
      instances.add(labels["service.instance.id"]!);
    }
  }
  expect(instances.size).toBe(1);
  const spans = orderedSpans(batches);
  // Habitat retains the oRPC boundary and maps unlisted span names to "operation".
  const names = new Set([
    "operation",
    "call_procedure",
    "handler",
    "Station.visit",
    "Codex.listPages",
    "Codex.listQueue",
    "Codex.resident",
    "Codex.resume",
  ]);
  expect(spans.every(({ name }) => names.has(name))).toBe(true);
  const completed = spans.filter(
    (span) =>
      span.status.code === 0 && BigInt(span.endTimeUnixNano) > BigInt(span.startTimeUnixNano)
  );
  const visits = completed.filter((span) => {
    if (span.name !== "Station.visit") return false;
    const labels = Object.fromEntries(
      span.attributes.map(({ key, value }) => [key, value.stringValue])
    );
    return labels["station.action"] === "add" && labels["station.outcome"] === "covered";
  });
  expect(visits.length).toBeGreaterThanOrEqual(expected.covered);
  const attempts = spans.filter(({ name }) => name === "Codex.resume");
  expect(attempts.length).toBe(expected.resumes);
  for (const attempt of attempts) {
    expect(completed.includes(attempt)).toBe(true);
    expect(visits.some(({ traceId }) => traceId === attempt.traceId)).toBe(true);
  }
  return [...instances][0]!;
}

// Exercise the shipped command against two separate queue records. The peers
// record native frames. They never imply that a signed-in agent executed a turn.
export function stationDriverProof(remote: StationFixture, open: OpenStationWriter) {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const authority = yield* Scope.fork(scope);
    const { ledger, binding } = yield* open(undefined, true).pipe(Scope.provide(authority));
    const holder = (address: string) => ({ address, session: Bun.randomUUIDv7() });
    const first = holder("codex/station-active");
    const stopped = holder("codex/station-stopped");
    const { dir, start, peer, check } = yield* ordinaryStation(
      remote.stationRoot,
      { ...binding, station: remote.peer, authority: binding.installation },
      stopped.session
    );
    const { collector, wire, batches, logs } = yield* Effect.acquireRelease(
      Effect.sync(nativeCollector),
      ({ collector }) => Effect.promise(() => collector.stop(true))
    );
    if (!collector.port) throw new Error("The trace collector did not bind a TCP port");
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        writerTracePort: collector.port,
        writerTraceHost: "pro",
      }),
      { mode: 0o600, flag: "wx" }
    );
    const connect = start.pipe(
      Effect.map((url) => modernHttp(url, "participant", {}, { name: "agent-bus", version: BUILD }))
    );
    const station = yield* Scope.fork(scope);
    const client = yield* connect.pipe(Scope.provide(station));
    const call = (name: string, args: object, caller = client) =>
      Effect.promise(() => caller.callTool({ name, arguments: args }));
    const member = (owner: typeof first) => ({
      ...owner,
      runtime: "codex",
      cwd: "/station",
      codexThreadId: owner.session,
    });
    const publisher = yield* joinStationSender(client);
    const standing = (wake: string) =>
      Effect.gen(function* () {
        const result = yield* call("bus_run_query", { name: "peers", args: {} });
        expect(result.structuredContent?.rows).toContainEqual(
          expect.objectContaining({ address: first.address, wake })
        );
      });
    yield* call("bus_join", { ...first, runtime: "codex", cwd: "/station" });
    yield* standing("no-codex-thread");
    for (const owner of [first, stopped])
      expect((yield* call("bus_join", member(owner))).structuredContent).toMatchObject({
        address: owner.address,
      });
    const position = (address: string) =>
      Effect.gen(function* () {
        const result = yield* ledger.mailboxAt(address, (yield* ledger.presenceAt()).cut);
        if (result.status !== "FOUND") throw new Error("Missing station mailbox");
        return result.position;
      });
    yield* standing("recorded");
    const before = yield* position(first.address);
    const sibling = yield* position(stopped.address);
    expect(peer.queue()).toEqual([]);
    const send = (owner: typeof first, source = client) =>
      Effect.gen(function* () {
        const result = yield* call(
          "bus_publish",
          {
            from: publisher.address,
            session: publisher.session,
            to: [owner.address],
            operation: Bun.randomUUIDv7(),
            body: "private-station-mail " + owner.address,
          },
          source
        );
        const id = result.structuredContent?.id;
        if (typeof id !== "string") throw new Error("Missing publication");
        return id;
      });
    const id = yield* send(first);
    const second = yield* send(stopped);
    const until = (ready: () => boolean) =>
      Effect.gen(function* () {
        while (!ready()) yield* Effect.sleep("40 millis");
      }).pipe(Effect.timeout("10 seconds"));
    const events = (method: string) =>
      peer.daemon.frames
        .filter((frame) => frame.method === method)
        .map((frame) => frame.params?.threadId);
    const inspected = () =>
      peer
        .queue()
        .filter((q) => q.method === "thread/read" && q.params.threadId === stopped.session).length;
    yield* until(() => events("thread/unsubscribe").includes(first.session) && inspected() > 0);
    for (const owner of [first, stopped])
      expect(peer.items(owner.session)).toMatchObject([
        { input: [{ text: formatNudge(owner.address) }] },
      ]);
    expect(events("thread/resume")).toEqual([first.session]);
    expect(events("thread/unsubscribe")).toEqual([first.session]);
    expect(yield* position(first.address)).toBe(before);
    expect(yield* position(stopped.address)).toBe(sibling);
    const item = peer.items(first.session)[0]!;
    const stillWaiting = peer.items(stopped.session);
    const request = { ...first, readId: Bun.randomUUIDv7() };
    const read = (args: object, source = client) =>
      call("bus_read", args, source).pipe(
        Effect.flatMap((reply) => Schema.decodeUnknownEffect(ReadResult)(reply.structuredContent))
      );
    const batch = yield* read(request);
    expect(batch.messages.map((row) => row.id)).toEqual([id]);
    if (!batch.receipt) throw new Error("Missing station read receipt");
    expect(batch.receipt).toMatchObject({ readId: request.readId, from: before, replayed: false });
    yield* until(() => !peer.items(first.session).length);
    expect(peer.queue().filter((q) => q.method === "thread/queue/delete")).toMatchObject([
      { params: { threadId: first.session, queuedSubmissionId: item.id } },
    ]);
    expect(peer.items(stopped.session)).toEqual(stillWaiting);

    yield* Scope.close(station, Exit.void);
    const instance = stationTraces(batches.splice(0), { covered: 2, resumes: 1 });
    const replacement = yield* Scope.fork(scope);
    const next = yield* connect.pipe(Scope.provide(replacement));
    const replay = yield* read(request, next);
    expect(replay.receipt).toEqual({ ...batch.receipt, replayed: true });
    expect(replay.messages).toEqual(batch.messages);
    expect(yield* position(first.address)).toBe(batch.receipt.through);
    expect(yield* position(stopped.address)).toBe(sibling);
    // New mail forces the replacement to inspect the stopped original again.
    // Its existing queue item must remain in place without a second resume.
    const previous = inspected();
    const later = yield* send(stopped, next);
    yield* until(() => inspected() > previous);
    expect(peer.items(stopped.session)).toEqual(stillWaiting);
    expect((yield* read(stopped, next)).messages.map((row) => row.id)).toEqual([second, later]);
    expect(peer.queue().filter((p) => p.method === "thread/queue/add")).toHaveLength(2);
    expect(events("thread/resume")).toEqual([first.session]);

    // A lost route and a tool refusal are different failures. Reuse the
    // original receipt and listener on either side of the replacement.
    yield* Scope.close(authority, Exit.void);
    expect((yield* call("bus_read", request, next)).isError).toBe(true);
    const manual = yield* open();
    expect(manual.binding).toEqual(binding);
    expect((yield* check).code).toBe(1);
    const free = member(holder("codex/station-fresh"));
    const head = yield* manual.ledger.end;
    expect((yield* call("bus_join", free, next)).isError).toBe(true);
    expect(
      (yield* call("bus_takeover", { ...free, holder: Bun.randomUUIDv7() }, next)).isError
    ).toBe(true);
    expect(yield* manual.ledger.end).toBe(head);
    expect((yield* read(request, next)).receipt).toEqual(replay.receipt);
    // An explicit denial by the listening authority is a third observation.
    const key = join(remote.stationRoot, remote.peer + ".key");
    const credential = readFileSync(key, "utf8");
    rmSync(key);
    expect((yield* call("bus_read", request, next)).isError).toBe(true);
    yield* Scope.close(replacement, Exit.void);
    expect(stationTraces(batches, { covered: 1, resumes: 0 })).not.toBe(instance);

    // Scan headers, spans, events and logs. Never print the wire on failure.
    const raw = wire.join("\n");
    const failures = logValues(logs, "station.forward", "station.failure");
    expect(failures).toEqual(["exchange", "tool", "tool", "response"]);
    for (const value of [
      first.address,
      first.session,
      stopped.address,
      stopped.session,
      publisher.address,
      id,
      second,
      later,
      request.readId,
      item.id,
      item.clientUserMessageId,
      "private-station-mail",
      "/tmp/bus-client-",
      remote.stationRoot,
      remote.peer,
      binding.installation,
      binding.incarnation,
      credential,
      "authorization",
    ])
      expect(raw.includes(value)).toBe(false);
  });
}

// Keep later mail pending across both retries so a fresh read is observable.
export function stationMailboxProof(remote: StationFixture, open: OpenStationWriter) {
  return Effect.gen(function* () {
    const { july, november, ledger, appends, lost, sent, restart, binding, session, connection } =
      yield* stationWithLoss(remote, open, ["bus_ack", "bus_wait"]);
    const inbox = "fixture/inbox";
    const holder = { address: inbox, session: sessionFor(inbox) };
    const call = (name: string, args: object) =>
      Effect.promise(() => july.callTool({ name, arguments: args }));
    for (const address of [sender, holder.address]) {
      const join = yield* call("bus_join", {
        address,
        session: sessionFor(address),
        runtime: "other",
        cwd: "/station",
      });
      expect(join.structuredContent).toMatchObject({ address });
    }
    const publish = (body: string) =>
      Effect.gen(function* () {
        const reply = yield* call("bus_publish", {
          from: sender,
          session: sessionFor(sender),
          to: [holder.address],
          body,
        });
        const id = reply.structuredContent?.id;
        if (typeof id !== "string") throw new Error("Missing station publication");
        return id;
      });
    const read = (extra: object = {}) =>
      call("bus_read", { ...holder, ...extra }).pipe(
        Effect.flatMap((reply) => Schema.decodeUnknownEffect(ReadResult)(reply.structuredContent))
      );
    const attention = () => call("bus_attention", holder);
    const initial = yield* ledger.mailboxAt(inbox, (yield* ledger.presenceAt()).cut);
    if (initial.status !== "FOUND") throw new Error("Missing initial station mailbox");
    const direct = yield* publish("ordinary wake");
    const before = yield* ledger.end;
    expect((yield* attention()).structuredContent).toMatchObject({
      items: [{ reason: "direct", message: { id: direct } }],
    });
    const small = yield* call("bus_read", { ...holder, maxResultBytes: MIN_READ_RESULT_BYTES });
    expect(small).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
      content: [{ type: "text", text: expect.stringContaining("allowance") }],
    });
    expect(yield* ledger.end).toBe(before);
    expect(appends()).toBe(0);

    // A native wake prompt supplies only the address and session.
    const ordinary = yield* read();
    expect(ordinary.messages.map((m) => m.id)).toEqual([direct]);
    if (!ordinary.receipt) throw new Error("Missing ordinary read receipt");
    const { readId, through } = ordinary.receipt;
    expect(ordinary.receipt).toEqual({
      readId,
      from: initial.position,
      through: before,
      replayed: false,
    });
    const { cut } = yield* ledger.presenceAt();
    expect(cut.head).toBe(before + 1);
    expect(yield* ledger.mailboxReceiptAt(inbox, readId, cut)).toMatchObject(
      savedAck(ordinary.receipt.from, through, direct)
    );
    expect(yield* ledger.mailboxAt(inbox, cut)).toMatchObject({
      status: "FOUND",
      position: through,
    });
    expect((yield* attention()).structuredContent).toEqual({ items: [] });
    const empty = yield* read();
    expect(empty.messages).toEqual([]);
    expect(empty.receipt).toBeUndefined();
    expect(yield* ledger.end).toBe(cut.head);

    const second = yield* publish("peek");
    const peekHead = yield* ledger.end;
    const peek = yield* read({ peek: true });
    expect(peek.messages.map((m) => m.id)).toEqual([second]);
    if (!peek.receipt) throw new Error("Missing station peek receipt");
    const receipt = peek.receipt;
    expect(receipt).toMatchObject({
      from: through,
      through: peekHead,
      replayed: false,
      basis: { ledger: binding.incarnation, t: peekHead },
      served: { count: 1, digest: mailboxServedDigest([second]) },
    });
    expect(receipt.readId).not.toBe(readId);
    const peekCut = (yield* ledger.presenceAt()).cut;
    expect(yield* ledger.mailboxAt(inbox, peekCut)).toMatchObject({
      status: "FOUND",
      position: through,
    });
    expect(yield* ledger.mailboxReceiptAt(inbox, receipt.readId, peekCut)).toMatchObject({
      status: "ABSENT",
    });
    expect(yield* ledger.end).toBe(peekHead);
    expect(appends()).toBe(1);
    const ack = () =>
      Effect.promise(() =>
        november.callTool({
          name: "bus_ack",
          arguments: { ...holder, receipt },
        })
      );
    const missing = yield* ack();
    expect(missing).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
      content: [{ type: "text", text: expect.stringMatching(/receipt/i) }],
    });
    expect(missing.structuredContent).toBeUndefined();
    const recorded = { readId: receipt.readId, from: through, through: peekHead };
    expect(lost.get("bus_ack")).toMatchObject({
      result: { structuredContent: { receipt: { ...recorded, replayed: false } } },
    });
    expect(yield* ledger.end).toBe(peekHead + 1);
    expect(appends()).toBe(2);

    // Use already queued mail to isolate ambiguous settlement from wait timing.
    const third = yield* publish("wait");
    const waitHead = yield* ledger.end;
    const wait = (extra: object = {}) =>
      call("bus_wait", { ...holder, timeoutSeconds: 5, ...extra });
    const uncertain = yield* wait();
    expect(sent).toEqual(["bus_ack", "bus_wait"]);
    expect(appends()).toBe(3);
    const {
      result: { structuredContent: batch },
    } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ result: Schema.Struct({ structuredContent: ReadResult }) })
    )(lost.get("bus_wait"));
    expect(batch.messages.map((m) => m.id)).toEqual([third]);
    if (!batch.receipt) throw new Error("Missing committed wait receipt");
    const waitId = batch.receipt.readId;
    expect(waitId).not.toBe(receipt.readId);
    expect(batch.receipt).toEqual({
      readId: waitId,
      from: peekHead,
      through: waitHead,
      replayed: false,
    });
    expect(uncertain).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
      content: [{ type: "text", text: expect.stringContaining(waitId) }],
    });
    expect(uncertain.structuredContent).toBeUndefined();
    expect(uncertain.content[0]).toMatchObject({
      text: expect.stringContaining(String(stationReadLimit)),
    });
    expect(yield* ledger.end).toBe(waitHead + 1);

    const next = yield* restart;
    const later = yield* publish("later");
    const after = (yield* next.ledger.presenceAt()).cut;
    expect(after.head).toBe(waitHead + 2);
    expect(yield* next.ledger.mailboxReceiptAt(inbox, receipt.readId, after)).toMatchObject(
      savedAck(through, peekHead, second)
    );
    expect(yield* next.ledger.mailboxReceiptAt(inbox, waitId, after)).toMatchObject(
      savedAck(peekHead, waitHead, third)
    );
    const replayed = yield* Schema.decodeUnknownEffect(AckResult)((yield* ack()).structuredContent);
    expect(replayed.receipt).toEqual({ ...recorded, replayed: true });
    expect(connection.sessionId).toBe(session);
    const retry = yield* Schema.decodeUnknownEffect(ReadResult)(
      (yield* wait({ readId: waitId, maxResultBytes: stationReadLimit })).structuredContent
    );
    expect(retry.messages).toEqual(batch.messages);
    expect(retry.receipt).toEqual({ ...batch.receipt, replayed: true });
    expect(sent).toEqual(["bus_ack", "bus_wait", "bus_ack", "bus_wait"]);
    const again = yield* read({ readId: waitId, peek: true });
    expect(again.messages).toEqual(batch.messages);
    expect(again.receipt).toEqual(retry.receipt);
    expect(next.appends()).toBe(0);
    expect(yield* next.ledger.end).toBe(after.head);
    const fresh = yield* read({ readId: retry.nextReadId });
    expect(fresh.messages.map((m) => m.id)).toEqual([later]);
    expect(fresh.receipt).toMatchObject({
      readId: retry.nextReadId,
      from: waitHead,
      replayed: false,
    });
    expect(next.appends()).toBe(1);
    expect(yield* next.ledger.end).toBe(after.head + 1);
  });
}

// A valid keyed read over the same private endpoint with one admission fact changed.
// Verify the refusal independently of the client's discovery and argument checks.
function rawRead(remote: StationFixture, target: StationTarget, input: Record<string, unknown>) {
  const ca = readFileSync(join(remote.stationRoot, "authority.pem"), "utf8");
  const version = McpProtocol.v2026_07_28.protocolVersion;
  return (extra: Record<string, string>) =>
    Effect.promise(async (signal) => {
      const response = await fetch(stationUrl, {
        unix: join(remote.stationRoot, "bus.sock"),
        tls: { ca },
        redirect: "error",
        signal,
        method: "POST",
        headers: {
          authorization: `Bearer ${remote.key}`,
          [targetHeader]: expectedTarget(target),
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": version,
          "mcp-method": "tools/call",
          "mcp-name": "bus_read",
          ...extra,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "bus_read",
            arguments: input,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": version,
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
            },
          },
        }),
      });
      await response.body?.cancel();
      return response.status;
    });
}

// Use the station port for every viewer read. A later publication distinguishes
// the saved observation from a fresh page at the current head.
function viewerProof(
  url: URL,
  participant: ModernHttp,
  ids: [string, string],
  publish: () => ReturnType<Owner["messaging"]["publish"]>
) {
  return Effect.gen(function* () {
    const viewer = yield* Effect.acquireRelease(
      Effect.promise(() => createViewer({ port: 0, busPort: Number(url.port), assets: new Map() })),
      (server) => Effect.promise(() => server.close())
    );
    const client: ViewerClient = createORPCClient(
      new RPCLink({ origin: viewer.url.origin, url: "/rpc" })
    );
    const page = yield* Effect.promise(() =>
      participant.callTool({
        name: "bus_run_query",
        arguments: { name: "history", args: { direction: "forward" } },
      })
    );
    const envelope = yield* Schema.decodeUnknownEffect(QueryEnvelope)(page.structuredContent);
    const content = page.content[0];
    if (content?.type !== "text") throw new Error("Missing history text");
    expect(JSON.parse(content.text)).toEqual(page.structuredContent);
    const { ledger, t, catalogueVersion, name, args } = envelope;
    const { limit: _, ...criteria } = args;
    const checked = checkReference({ ledger, t, catalogueVersion, name, criteria });
    if (!("reference" in checked)) throw new Error(checked.refused);
    const later = yield* publish();
    if (!later.id) throw new Error("Missing later station message");
    const pinned = yield* Effect.promise(() =>
      client.investigationPage({ reference: checked.reference })
    );
    expect(pinned.entries.map(({ message }) => message.id)).toEqual(ids);
    const tree = yield* Effect.promise(() => client.thread({ id: ids[0], ledger, t }));
    expect(tree.snapshot.t).toBe(t);
    expect(tree.messages[0]?.id).toBe(ids[0]);
    const peers = yield* Effect.promise(() => client.peers({}));
    expect(peers.peers.map((peer) => peer.address)).toContain(sender);
    const fresh = yield* Effect.promise(() => client.history({ limit: 50 }));
    expect(fresh.messages.map((message) => message.id)).toContain(later.id);
    return later.id;
  }).pipe(Effect.scoped);
}

export function stationHttpProof(
  remote: StationFixture,
  binding: ServeBinding,
  local: ModernHttp,
  owner: Owner,
  ledger: Ledger["Service"],
  gate: AckGate
) {
  return Effect.gen(function* () {
    const { address: inbox, held, release } = gate;
    if (!remote.key) {
      expect(existsSync(join(remote.stationRoot, "bus.sock"))).toBe(false);
      expect((yield* Effect.promise(() => local.listTools())).tools).toHaveLength(21);
      return;
    }
    const target: StationTarget = {
      ...binding,
      station: remote.peer,
      authority: binding.installation,
    };
    const link = { root: remote.stationRoot, target };
    const { client, tools } = yield* stationLink(transport.stationExchange(link));
    const { url, entry } = yield* bundledStation(remote.stationRoot, target);
    const participant = modernHttp(url, "participant", {}, { name: "agent-bus", version: BUILD });
    const expected = [
      "bus_ack",
      "bus_activity",
      "bus_attention",
      "bus_bulletin",
      "bus_directory",
      "bus_history",
      "bus_join",
      "bus_leave",
      "bus_orient",
      "bus_owned_addresses",
      "bus_peers",
      "bus_publish",
      "bus_queries",
      "bus_read",
      "bus_run_query",
      "bus_takeover",
      "bus_wait",
      "bus_wake",
    ];
    expect(tools.map((t) => t.name).sort()).toEqual(expected);
    const listed = (yield* Effect.promise(() => participant.listTools())).tools;
    expect(listed.map((tool) => tool.name).sort()).toEqual(expected);
    const readSchema = listed.find((tool) => tool.name === "bus_read")?.inputSchema;
    expect(readSchema?.required).not.toContain("readId");
    expect(readSchema?.required).not.toContain("maxResultBytes");
    expect(readSchema?.properties).toHaveProperty("peek");
    for (const name of ["bus_join", "bus_takeover"]) {
      const schema = listed.find((tool) => tool.name === name)?.inputSchema;
      expect(schema?.properties).not.toHaveProperty("codexThreadId");
      expect(schema?.properties?.runtime).toMatchObject({ enum: ["other", "human", "claude"] });
    }
    expect(listed.find((tool) => tool.name === "bus_queries")?.description).toContain("resident");
    const queries = yield* Effect.promise(() =>
      participant.callTool({ name: "bus_queries", arguments: {} })
    );
    expect(queries.structuredContent).toMatchObject({
      ledger: target.incarnation,
      raw: { tool: "bus_query", note: expect.stringContaining("resident") },
    });

    const invalid = yield* Effect.promise(() =>
      participant.callTool({
        name: "bus_run_query",
        arguments: { name: "history", args: { limit: 0 } },
      })
    );
    expect(invalid).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
    });
    expect(invalid.structuredContent).toBeUndefined();
    expect(invalid.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("limit"),
    });

    const descriptor = tools.find((t) => t.name === "bus_read");
    if (!descriptor) throw new Error("Missing read tool");
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({
        tool: tools.find((t) => t.name === name) ?? { ...descriptor, name },
        arguments: args,
      });
    const holder = { address: inbox, session: sessionFor(inbox) };
    const input = { ...holder, readId: Bun.randomUUIDv7(), maxResultBytes: 1_000_000 };
    const member = { runtime: "other" as const, cwd: "/station" };
    // Bypass station validation while the address is free. A takeover
    // on a vacant address otherwise follows the normal join path.
    const unclaimed = yield* ledger.end;
    const thread = Bun.randomUUIDv7();
    for (const name of ["bus_join", "bus_takeover"]) {
      const denied = yield* call(name, {
        ...member,
        address: inbox,
        session: thread,
        runtime: "codex",
        codexThreadId: thread,
        ...(name === "bus_takeover" && { holder: Bun.randomUUIDv7() }),
      });
      expect(denied).toMatchObject({
        isError: true,
        _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
      });
      expect(yield* ledger.end).toBe(unclaimed);
    }
    const joined = yield* Effect.promise(() =>
      participant.callTool({ name: "bus_join", arguments: { ...holder, ...member, orient: true } })
    );
    expect(joined.isError).not.toBe(true);
    const guidance = yield* Effect.promise(() =>
      participant.callTool({ name: "bus_orient", arguments: { cwd: member.cwd } })
    );
    const orientation = {
      status: "COMPLETE",
      cut: { incarnation: target.incarnation },
      candidates: { args: { cwd: member.cwd } },
    };
    expect(guidance.structuredContent).toMatchObject(orientation);
    expect(joined.structuredContent).toMatchObject({ address: holder.address, orientation });
    const peers = yield* Effect.promise(() =>
      participant.callTool({ name: "bus_peers", arguments: {} })
    );
    expect(peers.structuredContent).toMatchObject({
      peers: [{ address: inbox, runtime: member.runtime }],
    });

    expect((yield* ledger.presenceAt()).entries[0]?.presence?.installation).toBe(remote.peer);
    yield* owner.membership.join({ ...member, address: sender, session: sessionFor(sender) });
    // Bypass loopback validation. Even a valid holder must supply an operation
    // on the private authority, while the resident may still send without one.
    const joinedHead = yield* ledger.end;
    const unkeyed = yield* call("bus_publish", {
      from: holder.address,
      session: holder.session,
      to: [sender],
      body: "missing operation",
    });
    expect(unkeyed).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "failure", tag: "InvalidQuery" } },
      content: [{ type: "text", text: expect.stringContaining("operation") }],
    });
    expect(unkeyed.structuredContent).toBeUndefined();
    expect(yield* ledger.end).toBe(joinedHead);
    const publish = (body: string) =>
      owner.messaging.publish({
        from: sender,
        session: sessionFor(sender),
        to: [inbox],
        body,
      });
    const first = yield* publish("first");
    const second = yield* publish("second");
    if (!first.id || !second.id) throw new Error("Missing station message");
    const before = yield* ledger.end;
    const residentRead = () =>
      Effect.promise(() => local.callTool({ name: "bus_read", arguments: input }));
    expect((yield* residentRead()).isError).toBe(true);
    const refused = rawRead(remote, target, input);
    const dispatched = gate.reads;
    expect(yield* refused({ authorization: "" })).toBe(403);
    expect(yield* refused({ authorization: `Bearer ${"0".repeat(64)}` })).toBe(403);
    expect(yield* refused({ "mcp-session-id": "unrelated" })).toBe(400);
    expect(yield* refused({ "mcp-protocol-version": "2025-11-25" })).toBe(400);
    expect(yield* refused({ [targetHeader]: "" })).toBe(412);
    for (const change of [
      { station: crypto.randomUUID() },
      { authority: crypto.randomUUID() },
      { ledger: "another" },
      { incarnation: "bdifferent" },
      { era: target.era + 1 },
      { anchor: { ...target.anchor, head: target.anchor.head + 1 } },
      { anchor: { ...target.anchor, commit: "bdifferent" } },
    ]) {
      expect(yield* refused({ [targetHeader]: expectedTarget({ ...target, ...change }) })).toBe(
        412
      );
    }
    expect(gate.reads).toBe(dispatched);
    const raw = { query: "SELECT * WHERE { ?s ?p ?o } LIMIT 1" };
    expect(yield* Effect.flip(call("bus_query", raw))).toMatchObject({ reason: { code: -32602 } });
    yield* Effect.promise(async () => {
      await expect(
        participant.callTool({ name: "bus_query", arguments: raw })
      ).rejects.toMatchObject({ code: -32602 });
    });
    for (const args of [
      { ...holder, maxResultBytes: input.maxResultBytes },
      { ...holder, readId: input.readId },
      { ...input, maxResultBytes: stationReadLimit + 1 },
    ]) {
      expect((yield* call("bus_read", args)).isError).toBe(true);
      expect((yield* call("bus_wait", { ...args, timeoutSeconds: 0 })).isError).toBe(true);
    }
    expect(yield* ledger.end).toBe(before);
    const reading = yield* call("bus_read", input).pipe(Effect.forkChild);
    yield* Effect.raceFirst(
      Deferred.await(held),
      Fiber.join(reading).pipe(Effect.andThen(Effect.die("Read returned before commit gate")))
    );
    const { cut } = yield* ledger.presenceAt();
    expect(gate.reads).toBeGreaterThan(dispatched);
    expect(cut.head).toBe(before + 1);
    const saved = yield* ledger.mailboxReceiptAt(inbox, input.readId, cut);
    if (saved.status !== "FOUND" || saved.record.kind !== "ack")
      throw new Error("Missing acknowledgement");
    const { from, through, servedCount } = saved.record;
    expect(servedCount).toBe(2);
    expect(yield* ledger.mailboxAt(inbox, cut)).toMatchObject({
      status: "FOUND",
      position: through,
    });
    yield* Fiber.interrupt(reading);
    yield* Deferred.succeed(release, undefined);
    const laterId = yield* viewerProof(url, participant, [first.id, second.id], () =>
      publish("later")
    );
    expect((yield* residentRead()).isError).toBe(true);
    const head = yield* ledger.end;
    const read = (readId: string) =>
      Effect.promise(() =>
        participant.callTool({ name: "bus_read", arguments: { ...input, readId } })
      ).pipe(
        Effect.tap((reply) => Effect.sync(() => expect(reply.content[0]?.type).toBe("text"))),
        Effect.flatMap((reply) => Schema.decodeUnknownEffect(ReadResult)(reply.structuredContent))
      );
    const replay = yield* read(input.readId);
    expect(replay.messages.map((m) => m.id)).toEqual([first.id, second.id]);
    expect(replay.receipt).toMatchObject({
      readId: input.readId,
      from,
      through,
      replayed: true,
    });
    expect(yield* ledger.end).toBe(head);
    expect(gate.appends).toBe(1);
    expect((yield* read(replay.nextReadId)).messages.map((m) => m.id)).toEqual([laterId]);
    expect(yield* refused({})).toBe(200);
    const publisher = { from: sender, session: sessionFor(sender), expected: null };
    yield* owner.orientation.directory({
      ...publisher,
      operation: Bun.randomUUIDv7(),
      audience: [inbox],
      directory: {
        id: "project",
        name: "Project",
        aliases: ["/workspace/project"],
        concerns: [{ id: "delivery", name: "Delivery", topic: "delivery" }],
      },
    });
    yield* owner.orientation.bulletin({
      ...publisher,
      operation: Bun.randomUUIDv7(),
      scope: { kind: "programme" },
      action: "publish",
      body: "Fixture handoff",
    });
    yield* cliProof(url, ledger, remote.peer, entry);
    yield* stationWakeProof(url, local, ledger, entry);
    rmSync(join(remote.stationRoot, `${remote.peer}.key`));
    expect(yield* refused({})).toBe(403);
    const unavailable = yield* Effect.promise(() =>
      participant.callTool({ name: "bus_peers", arguments: {} })
    );
    expect(unavailable).toMatchObject({
      isError: true,
      _meta: { [McpSchema.TOOL_ERROR_META_KEY]: { kind: "internal" } },
    });
    expect(unavailable.structuredContent).toBeUndefined();
  });
}

function observePermit(permits: AddressPermits, gate: AckGate) {
  return Effect.gen(function* () {
    // Observe B both attempting and acquiring the same permit while A is mid-ACK.
    const attempted = yield* Deferred.make<void>();
    const exclusive = permits.exclusive;
    let entered = false;
    const observed: typeof exclusive = (address) => {
      const enter = exclusive(address);
      return <A, E, R>(work: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          if (address !== gate.address || (yield* RequestOrigin) !== "bus_read")
            return yield* enter(work);
          yield* Deferred.succeed(attempted, undefined);
          return yield* enter(
            Effect.suspend(() => {
              entered = true;
              expect(gate.finished).toBe(true);
              return work;
            })
          );
        });
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => spyOn(permits, "exclusive").mockImplementation(observed)),
      (spy) => Effect.sync(() => spy.mockRestore())
    );
    return { attempted: Deferred.await(attempted), entered: () => entered };
  });
}

export function stationServiceProof(
  { owner, ledger, native, installation }: ResidentWriter,
  bus: BoundBus,
  permits: AddressPermits,
  waiting: Deferred.Deferred<void>,
  gate: AckGate
) {
  return Effect.gen(function* () {
    const { address: inbox, held, release } = gate;
    const neighbor = "fixture/neighbor";
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    const station = (installation: string) =>
      bus.withInvocation({ invocation: { actor: "interactive", installation } });
    const first = station(a);
    const invocation = { actor: "interactive" as const, installation: b };
    const second = bus.withInvocation({ invocation });
    invocation.installation = a;
    expect(() => station(" ")).toThrow();
    const member = (address: string) => ({
      address,
      session: sessionFor(address),
      runtime: "other" as const,
      cwd: "/repo",
    });
    const holder = { address: inbox, session: sessionFor(inbox) };
    const sibling = { address: neighbor, session: sessionFor(neighbor) };
    const lookup = yield* Effect.acquireRelease(
      Effect.sync(() => spyOn(native, "originFor")),
      (spy) => Effect.sync(() => spy.mockRestore())
    );
    const joined = yield* first.membership.join({ ...member(inbox), topics: ["old"] });
    yield* second.membership.join(member(neighbor));
    expect(lookup).not.toHaveBeenCalled();
    yield* owner.membership.join(member(sender));
    const { entries } = yield* ledger.presenceAt();
    expect(entries.map(({ from, presence }) => [from, presence?.installation])).toEqual([
      [inbox, a],
      [neighbor, b],
      [sender, installation],
    ]);
    expect(entries.map((entry) => Object.hasOwn(entry, "origin"))).toEqual([false, false, true]);
    expect(lookup).toHaveBeenCalledTimes(1);
    const local = { address: sender, session: sessionFor(sender) };
    const { binding: expectedBinding } = yield* owner.wake.observeWake(local);
    for (const denied of [
      yield* Effect.flip(first.wake.observeWake(local)),
      yield* Effect.flip(first.wake.checkWakeBinding({ ...local, expectedBinding })),
    ]) {
      expect(isDefinedError(denied)).toBe(true);
      expect(denied).toMatchObject({ code: "NOT_OWNER" });
    }

    expect(yield* first.wake.wake({ session: local.session })).toEqual({
      addresses: [],
      owns: false,
      superseded: false,
    });

    // A second binding of A sees the open wait. B must never report it as local.
    const wait = yield* first.mailbox
      .wait({ ...holder, timeoutSeconds: 30 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(waiting);
    const conflict = (installation: string) =>
      Effect.flip(
        station(installation).membership.join({
          ...member(inbox),
          session: "another-session",
        })
      );
    expect((yield* conflict(a)).message).toContain("a wait open now");
    expect((yield* conflict(b)).message).toContain("no wait open");
    yield* Fiber.interrupt(wait);
    expect((yield* conflict(a)).message).toContain("no wait open");

    const publish = (to: string[], body: string) =>
      owner.messaging.publish({ from: sender, session: local.session, to, body });
    yield* publish(["#new"], "earlier decoy");
    const old = yield* publish(["#old", neighbor], "original");
    if (!old.id) throw new Error("Missing original message id");
    const input = { ...holder, readId: joined.nextReadId };
    const reading = yield* first.mailbox.read(input).pipe(Effect.forkChild);
    yield* Deferred.await(held);
    const permit = yield* observePermit(permits, gate);
    const wrong = yield* second.mailbox.read(input).pipe(Effect.flip, Effect.forkChild);
    yield* permit.attempted;
    const other = yield* second.mailbox.read(sibling);
    expect(other.messages.map(({ id }) => id)).toEqual([old.id]);
    expect(permit.entered()).toBe(false);
    yield* Deferred.succeed(release, undefined);
    const served = yield* Fiber.join(reading);
    const refused = yield* Fiber.join(wrong);
    expect(permit.entered()).toBe(true);
    expect(isDefinedError(refused)).toBe(true);
    expect(refused).toMatchObject({ code: "NOT_JOINED" });
    expect(served.messages.map(({ id }) => id)).toEqual([old.id]);
    if (!served.receipt) throw new Error("Missing original read receipt");
    expect(served.receipt).toMatchObject({ readId: input.readId, replayed: false });

    // Renew under different topics. Only A can recover the batch from the old subscription.
    lookup.mockClear();
    const renewed = yield* first.membership.join({ ...member(inbox), topics: ["new"] });
    expect(renewed).toMatchObject({ topics: ["new"], cursor: served.receipt.through });
    const later = yield* second.messaging.publish({
      from: sibling.address,
      session: sibling.session,
      to: ["#new"],
      body: "new mail",
    });
    if (!later.id) throw new Error("Missing new message id");
    const saved = yield* ledger.readEntry(later.id);
    if (saved.status !== "FOUND") throw new Error("Missing station publication");
    expect(Object.hasOwn(saved.message, "origin")).toBe(false);
    const directory = yield* second.orientation.directory({
      from: sibling.address,
      session: sibling.session,
      operation: Bun.randomUUIDv7(),
      expected: null,
      directory: { id: "station", name: "Station", aliases: ["/repo"], concerns: [] },
      audience: [sender],
    });
    expect(directory.status).toBe("APPLIED");
    yield* second.membership.leave(sibling);
    expect(lookup).not.toHaveBeenCalled();
    const head = yield* ledger.end;
    const injected = { ...input, installation: a };
    expect(yield* Effect.flip(second.mailbox.read(injected))).toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(yield* Effect.flip(second.mailbox.read(input))).toMatchObject({
      code: "NOT_JOINED",
    });
    const retry = station(a);
    const recovered = yield* retry.mailbox.read(input);
    expect(recovered.messages).toEqual(served.messages);
    expect(recovered.receipt).toEqual({ ...served.receipt, replayed: true });
    const fresh = yield* retry.mailbox.read({ ...holder, peek: true });
    expect(fresh.messages.map(({ id }) => id)).toEqual([later.id]);
    expect(gate.appends).toBe(1);
    expect(yield* ledger.end).toBe(head);
  });
}
