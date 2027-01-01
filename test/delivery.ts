import { join } from "node:path";
import { Ledger } from "@agent-bus/store/contract";
import { RequestOrigin } from "@agent-bus/store/observation";
import { Effect, Stream } from "effect";
import type { Native } from "../resources/native/contract.ts";
import { codexConnections } from "../resources/native/providers/codex/connections.ts";
import {
  type Holds,
  deliverOnce as sweep,
} from "../services/bus/src/service/modules/wake/model/policy/index.ts";
import { BusFixture } from "./bus-fixture.ts";

export const deliverOnce = (
  openQueue: Native["openQueue"],
  daemon: Native["daemon"],
  holds: Holds,
  recentRecipients?: Ledger["Service"]["recentRecipients"]
) =>
  Effect.flatMap(BusFixture, (fixture) =>
    sweep(fixture, () => ({ openQueue, daemon }), holds, recentRecipients)
  );

/** Long-running deliverer: wakes now, then whenever the ledger changes, and on its 15 s tick. */
export const runDeliverer = (codex: string | undefined) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    const holds: Holds = new Map();
    const { openQueue, daemon } = codexConnections(codex, yield* Effect.scope);
    const attempt = deliverOnce(openQueue, daemon, holds, ledger.recentRecipients).pipe(
      Effect.provideService(RequestOrigin, "codex_delivery"),
      Effect.catchCause((cause) => Effect.logWarning("Delivery cycle failed", cause))
    );
    yield* attempt;
    yield* ledger.changes.pipe(
      Stream.mapEffect(() => attempt),
      Stream.runDrain
    );
  });

export function daemonFixture(root: () => string) {
  let socketId = 0;
  const socketPath = () => join(root(), `d-${++socketId}.sock`);
  /**
   * A stand-in daemon on a Unix socket: WebSocket JSON-RPC at `/rpc`. It
   * records requests and answers each as `answer` says; "silent" sends nothing.
   */
  const standIn = (
    answer: (
      method: string,
      count: number,
      threadId: string
    ) => { result: unknown } | { error: { message: string } } | "silent" | "disconnect",
    socket = socketPath(),
    listing: ((count: number) => unknown) | { error: { message: string } } = () => ({
      data: [],
      nextCursor: null,
    }),
    codexHome = root()
  ) => {
    const late: Array<(reply?: { result: unknown } | { error: { message: string } }) => void> = [];
    const requests: Array<{ method: string; params?: unknown }> = [];
    const frames: Array<{ id: number; method: string; params?: { threadId?: string } }> = [];
    const counts = new Map<string, number>();
    const state = { open: 0 };
    const server = Bun.serve({
      unix: socket,
      fetch: (request, server) =>
        new URL(request.url).pathname === "/rpc" && server.upgrade(request)
          ? undefined
          : new Response("not found", { status: 404 }),
      websocket: {
        open: () => {
          state.open += 1;
        },
        close: () => {
          state.open -= 1;
        },
        message: (ws, data) => {
          const message = JSON.parse(String(data)) as {
            id?: number;
            method: string;
            params?: { threadId?: string };
          };
          requests.push({ method: message.method, params: message.params });
          if (message.id === undefined) return;
          frames.push({ ...message, id: message.id });
          const count = (counts.get(message.method) ?? 0) + 1;
          counts.set(message.method, count);
          const reply =
            message.method === "initialize"
              ? { result: { codexHome } }
              : message.method === "thread/loaded/list"
                ? typeof listing === "function"
                  ? { result: listing(count) }
                  : listing
                : answer(message.method, count, message.params?.threadId ?? "");
          if (reply === "disconnect") return ws.close();
          if (reply === "silent")
            late.push(
              (
                answer: { result: unknown } | { error: { message: string } } = ok(
                  message.method,
                  count,
                  message.params?.threadId ?? ""
                )
              ) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer }))
            );
          if (reply !== "silent")
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }));
        },
      },
    });
    const disconnected = Effect.gen(function* () {
      for (let i = 0; state.open > 0 && i < 150; i++) yield* Effect.sleep("10 millis");
      if (state.open !== 0) throw new Error("The stand-in daemon still has open connections");
    });
    return { socket, requests, frames, state, late, disconnected, stop: () => server.stop(true) };
  };
  const ok = (method: string, _count = 1, threadId = "t-1") => ({
    result:
      method === "thread/unsubscribe" ? { status: "unsubscribed" } : { thread: { id: threadId } },
  });
  const refuse = (message: string) => ({ error: { message } });
  return { standIn, socketPath, ok, refuse };
}
