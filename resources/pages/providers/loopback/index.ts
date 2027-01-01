import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Context, Duration, Effect, Exit, Layer, RcRef, Schema, Scope, Semaphore } from "effect";
import { McpClient, McpClientError, McpProtocol, McpSchema } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import { PageReadError, type Pages } from "../../contract.ts";
import { pagesResource } from "../../runtime.ts";
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const OPERATION_TIMEOUT_MILLIS = 10_000;
export const MAX_CONCURRENT_READS = 8;
/** The one business tool the viewer calls. */
export const QUERY_TOOL = "bus_run_query";

const isPageCeiling = Schema.is(
  Schema.Struct({ type: Schema.Literal("integer"), maximum: Schema.Int })
);
// A station may lose its authority while its own MCP endpoint is healthy.
// Keep ordinary tool refusals distinct without inspecting diagnostic text.
const isToolErrorInfo = Schema.is(McpSchema.ToolErrorInfo);
const isToolRefusal = (error: unknown) => {
  if (!McpClientError.isMcpClientError(error) || error.reason._tag !== "ToolError") return false;
  const info = error.reason.result._meta?.[McpSchema.TOOL_ERROR_META_KEY];
  return !isToolErrorInfo(info) || info.kind !== "internal";
};

export interface ConnectionOptions {
  readonly busPort: number;
  readonly timeoutMillis?: number;
}
/** One scoped connection and permit pool per viewer, including all pages of each read. */
export const connect = (options: ConnectionOptions): Effect.Effect<Pages, never, Scope.Scope> =>
  Effect.gen(function* () {
    const permits = Semaphore.makeUnsafe(MAX_CONCURRENT_READS);
    const timeout = options.timeoutMillis ?? OPERATION_TIMEOUT_MILLIS;
    const clientLayer = McpClient.layerHttp({
      name: "agent-bus-viewer",
      version: "1.0.0",
      url: `http://127.0.0.1:${options.busPort}/mcp`,
      protocol: McpProtocol.v2026_07_28,
      timeout,
      maxMessageBytes: MAX_MESSAGE_BYTES,
    }).pipe(Layer.provide(FetchHttpClient.layer));

    // The stateless protocol keeps no session, so one client and its discovered tools serve
    // every read: each page is one tools/call. The reference-counted client is kept only
    // once discovery succeeds. A missing tool invalidates it, so the next read discovers again;
    // reads still holding the invalidated client finish with it, and the last one closes it.
    const connection = yield* RcRef.make({
      acquire: Effect.gen(function* () {
        const client = Context.get(yield* Layer.build(clientLayer), McpClient.McpClient);
        return { client, tools: yield* client.listTools() };
      }),
      idleTimeToLive: Duration.infinity,
    });

    /** One saved-query page: the operation name, args and position are fixed here. */

    const runQuery: Pages["runQuery"] = (call) =>
      Effect.gen(function* () {
        const { client, tools } = yield* RcRef.get(connection);
        const tool = tools.find((candidate) => candidate.name === QUERY_TOOL);
        if (tool === undefined) {
          yield* RcRef.invalidate(connection);
          return yield* new PageReadError({ reason: "unavailable" });
        }
        const ceiling = tool.inputSchema.properties?.maxPageBytes;
        const requested = call.maxPageBytes;
        return yield* client.callTool({
          tool,
          schema: Schema.Unknown,
          arguments: {
            name: call.name,
            args: call.args,
            ...(requested !== undefined && isPageCeiling(ceiling) && ceiling.maximum >= requested
              ? { maxPageBytes: requested }
              : {}),
            ...(call.t === undefined ? {} : { t: call.t }),
            ...(call.cursor === undefined ? {} : { cursor: call.cursor }),
          },
        });
      }).pipe(
        Effect.mapError(
          (error) => new PageReadError({ reason: isToolRefusal(error) ? "tool" : "unavailable" })
        )
      );
    return { permits, timeout, runQuery };
  });
export const loopbackProvider = (options: ConnectionOptions) =>
  defineRuntimeProvider({
    id: "bus.pages.loopback",
    title: "Loopback viewer connection",
    provides: pagesResource,
    requires: [],
    build: () => {
      const scope = Scope.makeUnsafe();
      return providerFx.acquireRelease({
        acquire: connect(options).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
        ),
        release: () => Scope.close(scope, Exit.void),
      });
    },
  });
