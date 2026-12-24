import { OrientationResult } from "@agent-bus/protocol/orientation";
import { Peers } from "@agent-bus/protocol/query";
import { defineRuntimeProvider } from "@habitat-ai/sdk/runtime/providers";
import { providerFx } from "@habitat-ai/sdk/runtime/providers/effect";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { Sent, type Upstream } from "../../contract.ts";
import { upstreamResource } from "../../runtime.ts";
import * as Client from "./transport.ts";

function connect(port: number): Upstream {
  const url = `http://127.0.0.1:${port}/mcp`;
  const call = Client.call(url);
  const join = Client.join(url);
  const http = Effect.provide(FetchHttpClient.layer);
  return {
    join: (input, holder) =>
      (holder === undefined
        ? join("bus_join", input)
        : join("bus_takeover", { ...input, holder })
      ).pipe(http),
    publish: (input) => call("bus_publish", Sent, input).pipe(http),
    peers: () => call("bus_peers", Peers, {}).pipe(http),
    orient: (input) => call("bus_orient", OrientationResult, input).pipe(http),
  };
}

export const loopbackProvider = (port: number) =>
  defineRuntimeProvider({
    id: "bus.upstream.loopback",
    title: "Loopback MCP participant",
    provides: upstreamResource,
    requires: [],
    build: () =>
      providerFx.acquireRelease({
        acquire: Effect.sync(() => connect(port)),
        release: () => Effect.void,
      }),
  });
