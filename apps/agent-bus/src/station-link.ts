import { BUILD } from "@agent-bus/protocol/version";
import { Effect } from "effect";
import { McpClient, McpProtocol } from "effect/ai";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { stationRequestBytes, stationUrl } from "./station-transport";

export const inputBytes = 64 * 1024;
const protocol = McpProtocol.v2026_07_28;
const timeout = "30 seconds";

// Keep the private client out of the process-wide HTTP context. Only the
// injected adapter knows how to reach the authority or attach a credential.
export const stationLink = Effect.fnUntraced(function* (
  exchange: (request: Request) => Promise<Response>
) {
  let discovered = false;
  const http = HttpClient.make((request, url, signal) =>
    Effect.tryPromise({
      try: async () => {
        const { body, headers } = request;
        if (
          url.href !== stationUrl ||
          request.method !== "POST" ||
          headers["mcp-protocol-version"] !== protocol.protocolVersion ||
          headers["mcp-session-id"] !== undefined ||
          body._tag !== "Uint8Array" ||
          body.text === undefined ||
          body.contentLength > stationRequestBytes
        )
          throw new Error("Invalid private station request.");
        // Effect can retry a contradictory version rejection during discovery.
        if (headers["mcp-method"] === "server/discover") {
          if (discovered) throw new Error("Repeated station discovery.");
          discovered = true;
        }
        const response = await exchange(
          new Request(stationUrl, {
            method: "POST",
            headers: { ...headers },
            body: body.text,
            redirect: "error",
            signal,
          })
        );
        if (response.redirected || response.headers.has("mcp-session-id")) {
          await response.body?.cancel();
          throw new Error("Unexpected station redirect or session.");
        }
        return HttpClientResponse.fromWeb(request, response);
      },
      catch: () =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "Station exchange failed.",
          }),
        }),
    })
  );
  const transport = yield* McpClient.http({
    url: stationUrl,
    protocol,
    maxMessageBytes: 8 * 1024 * 1024,
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  const client = yield* McpClient.make({ name: "agent-bus-station", version: BUILD, timeout }).pipe(
    Effect.provideService(McpClient.Transport, transport)
  );
  // Allow a newer authority to advertise more tools within one bounded page.
  const tools = yield* client.listTools({ timeout, limits: { maxPages: 1, maxItems: 32 } });
  return { client, tools };
});
