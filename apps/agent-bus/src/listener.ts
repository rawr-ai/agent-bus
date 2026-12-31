import { busSkill, mailGuidance } from "@agent-bus/protocol/guidance";
import { MAX_WAIT_SECONDS } from "@agent-bus/protocol/limits";
import { writerMcpPath } from "@agent-bus/protocol/version";
import { BunHttpServer } from "@effect/platform-bun";
import { Context, Effect, Layer } from "effect";
import { McpProtocol, McpServer } from "effect/ai";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

/** The HTTP server's idle timeout, long enough for the longest wait; Bun's default is 10 s. */
export const IDLE_TIMEOUT_SECONDS = MAX_WAIT_SECONDS + 15;

/**
 * Rejects requests whose Host is not this loopback server, so a web page that
 * rebinds a domain to 127.0.0.1 cannot reach the bus. Refuse browser MCP
 * requests here so the transport cannot echo the supplied Origin in its error.
 */
const localOnly = (version: string, caller: Context.Context<never>) =>
  HttpRouter.middleware(
    Effect.gen(function* () {
      const approvedPath = writerMcpPath(version);
      const { address } = yield* HttpServer.HttpServer;
      const port = address._tag === "UnixPathAddress" ? undefined : address.port;
      const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
      return (httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const approved = request.url === approvedPath;
          const browserMcp =
            request.headers.origin !== undefined &&
            (approved || request.url.split("?", 1)[0] === "/mcp");
          if (browserMcp || !hosts.has(request.headers.host ?? ""))
            return HttpServerResponse.empty({ status: 403 });
          // Only this release's exact path reaches the same MCP endpoint. Other paths stay unrouted.
          const admitted = Effect.provideContext(httpEffect, caller);
          return approved
            ? yield* Effect.provideService(
                admitted,
                HttpServerRequest.HttpServerRequest,
                request.modify({ url: "/mcp" })
              )
            : yield* admitted;
        });
    }),
    { global: true }
  );

const health = HttpRouter.add("GET", "/health", HttpServerResponse.text("ok"));

const instructions = `Agent Bus: Join once with bus_join at your own address; give delegates their own. Pass your own session id ($CLAUDE_CODE_SESSION_ID or $CODEX_THREAD_ID from your Claude/Codex shell, or your conversation id, never another session's). Take over only when the human directs it.
On a wake, call bus_read unless your task requires keeping mail unread. Follow bus_read recovery after errors. Ordinary reading needs no rejoin, and an empty or refused read is not a reason to join. For bus_publish replies, choose the recipients in to and set replyTo to the message id. Pause with bus_activity. A finished delegate or one-shot run calls bus_leave before it exits.
${mailGuidance}`;

/** Share one guarded HTTP surface across the selected writer and the injected test catalogue. */
export const listener = <R, E>(
  options: { readonly port: number; readonly version: string },
  registrations: Layer.Layer<never, E, R>,
  caller = Context.empty()
) => {
  const endpoint = McpServer.layerHttp({
    name: "agent-bus",
    version: options.version,
    instructions,
    path: "/mcp",
    protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
    allowSessionTermination: true,
    allowSubscriptions: false,
    registrations: Layer.mergeAll(registrations, McpServer.skill(busSkill)),
  });
  return HttpRouter.serve(Layer.mergeAll(endpoint, health, localOnly(options.version, caller)), {
    disableLogger: true,
  }).pipe(
    Layer.provideMerge(
      BunHttpServer.layer({
        hostname: "127.0.0.1",
        port: options.port,
        // Bound idle connections while allowing the longest bus_wait or bus_wake.
        idleTimeout: IDLE_TIMEOUT_SECONDS,
        // A silent TCP client can hold Bun's stop open. Leave time for provider
        // cleanup within the writer's five-second shutdown budget.
        gracefulShutdownTimeout: "2 seconds",
      })
    )
  );
};
